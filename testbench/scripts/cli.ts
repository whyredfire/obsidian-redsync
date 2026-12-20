// oxlint-disable no-await-in-loop -- the bench drives the devices one step at a time, and each check must follow the action it checks
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once as nextEvent } from "node:events";

import { newVaultKeys, sealForLink } from "../../plugin/src/crypto.ts";
import {
  CLI_SERVICE,
  device,
  DEVTOOLS,
  json,
  newInvite,
  read,
  resetDevices,
  run,
  SERVER,
  SERVER_FROM_DEVICES,
  setOnline,
  sleep,
  snapshot,
  synced,
} from "./bench.ts";

const LIMIT_MS = 3000;
const ENCRYPTED = process.argv.includes("--encrypted");
const PASSPHRASE = "correct horse battery staple";
const VAULT = "/vault";
const C_CONTAINER = `redsync-testbench-${CLI_SERVICE}-1`;
let failures = 0;

const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) {
    failures += 1;
  }

  console.log(`${ok ? "PASS" : "FAIL"} ${what}${detail ? ` (${detail})` : ""}`);
};

const waitUntil = async (
  what: string,
  test: () => Promise<boolean> | boolean,
  limitMs = LIMIT_MS
) => {
  const start = Date.now();

  while (Date.now() - start < 60_000) {
    if (await test()) {
      const took = Date.now() - start;

      if (took > limitMs) {
        failures += 1;
      }

      console.log(
        `${took <= limitMs ? "PASS" : "SLOW"} ${what} (${(took / 1000).toFixed(1)} s)`
      );

      return;
    }

    await sleep(100);
  }

  failures += 1;
  console.log(`FAIL ${what} (not within 60 s)`);
};

const onC = (script: string, input?: string) => {
  const result = spawnSync(
    "docker",
    ["compose", "exec", "-T", CLI_SERVICE, "sh", "-c", script],
    { input, encoding: "utf-8" }
  );

  return {
    out: (result.stdout ?? "") + (result.stderr ?? ""),
    code: result.status ?? -1,
  };
};

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

const writeC = (path: string, text: string) =>
  onC(
    `mkdir -p "$(dirname ${quote(`${VAULT}/${path}`)})" && cat > ${quote(`${VAULT}/${path}`)}`,
    text
  );

const readC = (path: string) => {
  const { out, code } = onC(`cat ${quote(`${VAULT}/${path}`)}`);

  return code === 0 ? out : null;
};

const existsC = (path: string) =>
  onC(`test -e ${quote(`${VAULT}/${path}`)}`).code === 0;

const watchLog = () => onC("cat /tmp/watch.log 2>/dev/null").out;

const startWatch = () =>
  execFileSync("docker", [
    "compose",
    "exec",
    "-d",
    CLI_SERVICE,
    "sh",
    "-c",
    `exec redsync watch ${VAULT} --debug >> /tmp/watch.log 2>&1`,
  ]);

const stopWatch = async () => {
  onC(`kill $(cat ${VAULT}/.redsync/lock) 2>/dev/null`);

  while (existsC(".redsync/lock")) {
    await sleep(100);
  }
};

const snapshotC = () => {
  const { out } = onC(
    `cd ${VAULT} && find . -mindepth 1 -name '.*' -prune -o -type d -printf '%P/\\0(folder)\\0' -o -name '*.md' -printf '%P\\0' -exec cat {} \\; -printf '\\0'`
  );

  const parts = out.split("\0");

  return Object.fromEntries(
    Array.from({ length: Math.floor(parts.length / 2) }, (_, pair) => [
      parts[2 * pair],
      parts[2 * pair + 1],
    ])
  );
};

const notesOf = (files: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(files)
      .filter(([path]) => path.endsWith(".md") || path.endsWith("/"))
      .toSorted()
  );

const a = await device(DEVTOOLS.a);

await resetDevices([a]);

try {
  setOnline(true, C_CONTAINER);
} catch {
  // oxlint-disable-next-line no-empty -- C is already connected
}

await stopWatch();

onC(`rm -rf ${VAULT} /tmp/watch.log && mkdir ${VAULT}`);

const keys = ENCRYPTED
  ? await newVaultKeys(PASSPHRASE)
  : { kdfSalt: null, keyCheck: null };

const joinedA = await json("POST", "/v1/vaults", {
  invite: newInvite(),
  name: "Bench",
  deviceName: "Device A",
  encrypted: ENCRYPTED,
  ...keys,
});

await run(a, "await plugin.connect(...arg)", [
  SERVER_FROM_DEVICES,
  joinedA,
  "Device A",
  ENCRYPTED ? PASSPHRASE : undefined,
]);

await run(
  a,
  `await app.vault.createFolder("Before"); await app.vault.create("Before/one.md", "one"); await app.vault.create("Merge.md", "first\\nsecond\\nthird\\n"); await app.vault.createBinary("data.bin", new Uint8Array([1, 2, 3]).buffer);`
);

await waitUntil(
  "A uploads its files",
  async () =>
    (await synced(a)) &&
    (await run<number>(a, "return plugin.status.pending ?? 0;")) === 0,
  10_000
);

const handover = ENCRYPTED ? await sealForLink(PASSPHRASE) : undefined;

const { code } = await json(
  "POST",
  `/v1/vaults/${joinedA.vault.id}/enrolments`,
  { sealed: handover?.sealed ?? null },
  joinedA.token
);

const linkParams = new URLSearchParams({
  server: SERVER_FROM_DEVICES,
  vault: joinedA.vault.id,
  code,
});

if (handover) {
  linkParams.set("key", handover.key);
}

const link = `obsidian://red-sync?${linkParams}`;

const notEmpty =
  (writeC("stray.md", "x"), onC(`redsync join ${quote(link)} ${VAULT}`));

check(
  "joining refuses a folder that is not empty",
  notEmpty.code === 2,
  notEmpty.out.trim()
);

onC(`rm ${VAULT}/stray.md`);

const joined = onC(`redsync join ${quote(link)} ${VAULT} --name "Device C"`);

check(
  `C joins with the setup link${
    ENCRYPTED ? ", the passphrase coming with it" : ""
  }`,
  joined.code === 0,
  joined.out.trim()
);

if (joined.code !== 0) {
  process.exit(1);
}

const configMode = onC(`stat -c %a ${VAULT}/.redsync/config.json`).out.trim();

check(
  "C's token is readable only by its owner",
  configMode === "600",
  configMode
);

const once = onC(`redsync sync ${VAULT} --timeout 60`);

check(
  "a single run downloads the vault and exits",
  once.code === 0 &&
    readC("Before/one.md") === "one" &&
    readC("Merge.md") === "first\nsecond\nthird\n",
  `exit ${once.code}`
);

startWatch();

await waitUntil(
  "C connects",
  () => watchLog().includes("Status: synced."),
  10_000
);

const lockedOut = onC(`redsync sync ${VAULT}`);

check(
  "a second run on the same folder is refused",
  lockedOut.code === 1 && lockedOut.out.includes("already runs"),
  lockedOut.out.trim()
);

await run(
  a,
  `await app.vault.modify(app.vault.getFileByPath("Before/one.md"), "one, edited on A");`
);

await waitUntil(
  "an edit on A reaches C",
  () => readC("Before/one.md") === "one, edited on A"
);

writeC("From C/deep/new.md", "written on C");

await waitUntil(
  "a note in a new folder on C reaches A",
  async () => (await read(a, "From C/deep/new.md")) === "written on C"
);

writeC("From C/deep/new.md", "edited on C");

await waitUntil(
  "an edit on C reaches A",
  async () => (await read(a, "From C/deep/new.md")) === "edited on C"
);

onC(`rm -r ${quote(`${VAULT}/From C`)}`);

await waitUntil(
  "a deletion on C reaches A",
  async () =>
    (await read(a, "From C/deep/new.md")) === null &&
    !(await run<boolean>(a, `return !!app.vault.getFolderByPath("From C");`))
);

await run(
  a,
  `await app.fileManager.trashFile(app.vault.getFolderByPath("Before"));`
);

await waitUntil(
  "a deletion on A reaches C, into its .trash",
  () => !existsC("Before") && existsC(".trash/Before/one.md")
);

writeC(".agent/scratch.md", "private");

writeC(".hidden.md", "private");

writeC("visible.md", "public");

await waitUntil(
  "a note next to hidden ones reaches A",
  async () => (await read(a, "visible.md")) === "public"
);

check(
  "hidden files and folders stay on C",
  (await read(a, ".hidden.md")) === null &&
    (await read(a, ".agent/scratch.md")) === null
);

setOnline(false, C_CONTAINER);

const offlineAt = watchLog().split("\n").length;

await waitUntil(
  "C notices it is offline",
  () =>
    watchLog()
      .split("\n")
      .slice(offlineAt)
      .some((line) => line.includes("Status: offline.")),
  35_000
);

await run(
  a,
  `await app.vault.modify(app.vault.getFileByPath("Merge.md"), "first, from A\\nsecond\\nthird\\n"); await app.vault.modifyBinary(app.vault.getFileByPath("data.bin"), new Uint8Array([4, 5, 6]).buffer);`
);

writeC("Merge.md", "first\nsecond\nthird, from C\n");

onC(`printf '\\007\\010\\011' > ${VAULT}/data.bin`);

await sleep(2000);

setOnline(true, C_CONTAINER);

const merged = "first, from A\nsecond\nthird, from C\n";

await waitUntil(
  "edits made on both while C was offline merge",
  async () =>
    readC("Merge.md") === merged && (await read(a, "Merge.md")) === merged,
  35_000
);

const copies = () =>
  onC(`ls ${VAULT} | grep -c 'data (Conflicted copy'`).out.trim();

await waitUntil(
  "a binary changed on both is kept twice, on both",
  async () =>
    copies() === "1" &&
    (await run<number>(
      a,
      `return app.vault.getFiles().filter((f) => f.path.startsWith("data") && f.path.includes("(Conflicted copy")).length;`
    )) === 1,
  10_000
);

await stopWatch();

await run(a, `await app.vault.create("While stopped.md", "from A");`);

writeC("visible.md", "public, edited while stopped");

startWatch();

await waitUntil(
  "a note made on A while C was stopped arrives when it starts",
  () => readC("While stopped.md") === "from A",
  10_000
);

await waitUntil(
  "an edit made on C while stopped reaches A",
  async () => (await read(a, "visible.md")) === "public, edited while stopped",
  10_000
);

const commitAsA = async (paths: string[], blobId: string) => {
  const ws = new WebSocket(`${SERVER.replace("http", "ws")}/v1/ws`);
  await nextEvent(ws, "open");
  const welcome = nextEvent(ws, "message");
  ws.send(
    JSON.stringify({
      type: "hello",
      vault: joinedA.vault.id,
      token: joinedA.token,
      epoch: null,
      since: 0,
      protocol: 3,
      plugin: "0.2.2",
    })
  );
  await welcome;

  const result = Promise.withResolvers<{ status: string }[]>();

  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));

    if (message.type === "result") {
      result.resolve(message.results);
    }
  });

  const ops = paths.map((path) => ({
    pathId: path,
    baseVersion: 0,
    blobId,
    meta: JSON.stringify({ path, mtime: Date.now(), size: 4 }),
  }));

  ws.send(JSON.stringify({ type: "commit", req: "bad-names", ops }));
  const results = await result.promise;
  ws.close();

  return results;
};

if (!ENCRYPTED) {
  const content = new TextEncoder().encode("evil");
  const blobId = createHash("sha256").update(content).digest("hex");
  await fetch(`${SERVER}/v1/vaults/${joinedA.vault.id}/blobs/${blobId}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${joinedA.token}` },
    body: content,
  });
  const config = readC(".redsync/config.json");

  const results = await commitAsA(
    ["../escape.md", ".redsync/config.json", "ok/../../escape2.md"],
    blobId
  );

  check(
    "the server takes the three bad names from A",
    results.every((result) => result.status === "ok"),
    JSON.stringify(results)
  );
  await run(a, `await app.vault.create("After bad names.md", "x");`);
  await waitUntil(
    "a note after names C refuses still arrives",
    () => readC("After bad names.md") === "x",
    10_000
  );
  const outside = onC("ls / | grep -c escape").out.trim();

  const refused = watchLog()
    .split("\n")
    .filter((line) =>
      line.includes("has a name this device cannot use")
    ).length;

  check("C refuses the three names", refused === 3, `${refused} notices`);
  check(
    "nothing is written outside the folder or over C's state",
    outside === "0" && readC(".redsync/config.json") === config,
    `escapes: ${outside}`
  );
}

await waitUntil(
  "A and C hold the same notes",
  async () =>
    JSON.stringify(notesOf(await snapshot(a))) ===
    JSON.stringify(notesOf(snapshotC())),
  10_000
);

const rss = onC(
  `grep VmRSS /proc/$(cat ${VAULT}/.redsync/lock)/status`
).out.trim();

const size = onC(
  "du -h $(readlink -f /usr/local/bin/redsync) | cut -f1"
).out.trim();

console.log(
  `C: ${onC("uname -m").out.trim()}, executable ${size}, ${rss.replaceAll(/\s+/gu, " ")}`
);

const errors = watchLog()
  .split("\n")
  .filter((line) => /Synchronisation step failed|Stopped:/u.test(line));

check(
  "C's log has no failed steps",
  errors.length === 0,
  errors.slice(0, 3).join(" | ")
);

await stopWatch();

console.log(
  failures === 0
    ? "\nAll checks passed."
    : `\n${failures} check(s) failed. C's log: docker compose exec ${CLI_SERVICE} cat /tmp/watch.log`
);

process.exit(failures === 0 ? 0 : 1);
