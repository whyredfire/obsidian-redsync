// Shared folders (docs/shared-folders.md): A shares a folder of the vault, B picks it up without a link, and the
// Linux client on C joins only that folder. Run after a plug-in build and "cd cli && bun run build".
// With --encrypted the vault, and so each share, is end-to-end encrypted.
import { execFileSync, spawnSync } from "node:child_process";
import { newVaultKeys } from "../../plugin/src/crypto.ts";
import { B_CONTAINER, CLI_SERVICE, device, DEVTOOLS, json, newInvite, read, resetDevices, run, SERVER, SERVER_FROM_DEVICES, setOnline, sleep, synced } from "./bench.ts";

const LIMIT_MS = 3000;
const ENCRYPTED = process.argv.includes("--encrypted");
const PASSPHRASE = "correct horse battery staple";
const ROOT = "/agents";
const C_CONTAINER = `redsync-testbench-${CLI_SERVICE}-1`;
let failures = 0;

function check(what: string, ok: boolean, detail = ""): void {
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} ${what}${detail ? ` (${detail})` : ""}`);
}

async function waitUntil(what: string, test: () => Promise<boolean> | boolean, limitMs = LIMIT_MS): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < 60_000) {
        if (await test()) {
            const took = Date.now() - start;
            if (took > limitMs) failures++;
            console.log(`${took <= limitMs ? "PASS" : "SLOW"} ${what} (${(took / 1000).toFixed(1)} s)`);
            return;
        }
        await sleep(100);
    }
    failures++;
    console.log(`FAIL ${what} (not within 60 s)`);
}

function onC(script: string, input?: string): { out: string; code: number } {
    const result = spawnSync("docker", ["compose", "exec", "-T", CLI_SERVICE, "sh", "-c", script], { input, encoding: "utf8" });
    return { out: (result.stdout ?? "") + (result.stderr ?? ""), code: result.status ?? -1 };
}
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const writeC = (path: string, text: string) => onC(`mkdir -p "$(dirname ${quote(`${ROOT}/${path}`)})" && cat > ${quote(`${ROOT}/${path}`)}`, text);
const readC = (path: string) => {
    const { out, code } = onC(`cat ${quote(`${ROOT}/${path}`)}`);
    return code === 0 ? out : null;
};
const existsC = (path: string) => onC(`test -e ${quote(`${ROOT}/${path}`)}`).code === 0;
const listC = (folder: string) => onC(`cd ${quote(`${ROOT}/${folder}`)} && find . -mindepth 1 -name '.*' -prune -o -type f -print | sort`).out.trim().split("\n").filter(Boolean);
const log = (name: string) => onC(`cat /tmp/${name}.log 2>/dev/null`).out;
const watch = (name: string, folder: string) =>
    execFileSync("docker", ["compose", "exec", "-d", CLI_SERVICE, "sh", "-c", `exec redsync watch ${ROOT}/${folder} --debug >> /tmp/${name}.log 2>&1`]);
// The client's container has no ps, pgrep, or pkill.
const WATCHERS = `for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null | grep -q '^redsync watch' && echo \${p#/proc/}; done`;
const running = () => onC(`${WATCHERS} | wc -l`).out.trim();
const stopWatchers = () => onC(`kill $(${WATCHERS}) 2>/dev/null; sleep 0.5`);

/** A's or B's knowledge of the shares: folder paths, and which have an engine running. */
const sharesOn = (page: typeof a) =>
    run<{ path: string; running: boolean }[]>(page, `return plugin.shares.map((s) => ({ path: s.path, running: plugin.shareEngines.has(s.record.id) }));`);
const allSynced = async (page: typeof a) => (await synced(page)) && (await run<number>(page, "return plugin.status.pending ?? 0;")) === 0;
/** Waits for a device to settle; when it does not, says which engine holds it up. */
async function settle(page: typeof a, what: string): Promise<void> {
    const before = failures;
    await waitUntil(what, () => allSynced(page), 10_000);
    if (failures > before) console.log(`  statuses: ${JSON.stringify(await run(page, "return [...plugin.statuses];"))}`);
}
/** The main vault's current paths, as the server has them (readable only when the vault is not encrypted). */
const mainPaths = async () => {
    const listing = await json("GET", `/v1/vaults/${joinedA.vault.id}/files`, undefined, joinedA.token);
    return (listing.files as { blobId: string | null; meta: string }[]).filter((f) => f.blobId).map((f) => JSON.parse(f.meta).path as string);
};

const a = await device(DEVTOOLS.a);
const b = await device(DEVTOOLS.b);
await resetDevices([a, b]);
for (const container of [B_CONTAINER, C_CONTAINER]) {
    try {
        setOnline(true, container);
    } catch {
        // Already connected.
    }
}
stopWatchers();
onC(`rm -rf ${ROOT} /tmp/*.log && mkdir ${ROOT}`);

// A starts a vault with a private note and a project folder; B joins.
const keys = ENCRYPTED ? await newVaultKeys(PASSPHRASE) : { kdfSalt: null, keyCheck: null };
const joinedA = await json("POST", "/v1/vaults", { invite: newInvite(), name: "Bench", deviceName: "Device A", encrypted: ENCRYPTED, ...keys });
const { code } = await json("POST", `/v1/vaults/${joinedA.vault.id}/enrolments`, undefined, joinedA.token);
const joinedB = await json("POST", `/v1/vaults/${joinedA.vault.id}/devices`, { code, deviceName: "Device B" });
const secret = ENCRYPTED ? PASSPHRASE : undefined;
await run(a, "await plugin.connect(...arg)", [SERVER_FROM_DEVICES, joinedA, "Device A", secret]);
await run(b, "await plugin.connect(...arg)", [SERVER_FROM_DEVICES, joinedB, "Device B", secret]);
await run(a, `await app.vault.create("Journal.md", "private"); await app.vault.createFolder("Agents/Project"); await app.vault.create("Agents/Project/Plan.md", "plan");`);
await waitUntil("B has A's notes", async () => (await read(b, "Agents/Project/Plan.md")) === "plan" && (await read(b, "Journal.md")) === "private", 10_000);

// A device that does not keep shared folders apart blocks the first share; one that does not exist any more is
// disconnected first. Here both are new, so sharing works.
const link = await run<string>(a, `const share = await plugin.share("Agents/Project"); await new Promise((r) => setTimeout(r, 500)); return await plugin.linkFor([share]);`);
check("A shares a folder and gets a link", link.startsWith("obsidian://red-sync?"), link.slice(0, 40));
await waitUntil("B picks up the share without a link", async () => JSON.stringify(await sharesOn(b)) === JSON.stringify([{ path: "Agents/Project", running: true }]), 10_000);

// C joins with the link, and gets the folder only.
const joined = onC(`redsync join ${quote(link)} ${ROOT}/project --name Agents`);
check("C joins the shared folder", joined.code === 0, joined.out.trim());
watch("project", "project");
await waitUntil("C downloads the folder's note to the root of its folder", () => readC("project/Plan.md") === "plan", 10_000);
check("C has nothing else of the vault", JSON.stringify(listC("project")) === JSON.stringify(["./Plan.md"]), listC("project").join(", "));
const tokenC = JSON.parse(onC(`cat ${ROOT}/project/.redsync/config.json`).out).token;
const refused = await fetch(`${SERVER}/v1/vaults/${joinedA.vault.id}/files`, { headers: { authorization: `Bearer ${tokenC}` } });
check("C's token is refused for the vault", refused.status === 404, String(refused.status));
const linkRefused = await fetch(`${SERVER}/v1/vaults/${JSON.parse(onC(`cat ${ROOT}/project/.redsync/config.json`).out).vaultId}/enrolments`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokenC}`, "content-type": "application/json" },
    body: "{}",
});
check("C cannot create setup links", linkRefused.status === 403, String(linkRefused.status));

// Every direction.
writeC("project/From agent.md", "written by an agent");
await waitUntil("a note from C reaches A inside the shared folder", async () => (await read(a, "Agents/Project/From agent.md")) === "written by an agent");
await waitUntil("and B", async () => (await read(b, "Agents/Project/From agent.md")) === "written by an agent");
await run(a, `await app.vault.modify(app.vault.getFileByPath("Agents/Project/Plan.md"), "plan, edited on A");`);
await waitUntil("an edit on A reaches C", () => readC("project/Plan.md") === "plan, edited on A");
await run(b, `await app.vault.modify(app.vault.getFileByPath("Agents/Project/Plan.md"), "plan, edited on B");`);
await waitUntil("an edit on B reaches C", () => readC("project/Plan.md") === "plan, edited on B");
await run(a, `await app.vault.modify(app.vault.getFileByPath("Journal.md"), "private, edited");`);
await waitUntil("an edit outside the share reaches B", async () => (await read(b, "Journal.md")) === "private, edited");
check("and never C", !onC(`grep -rl private ${ROOT}`).out.trim(), onC(`grep -rl private ${ROOT}`).out.trim());
if (!ENCRYPTED) check("notes made in the share are not in the vault on the server", !(await mainPaths()).some((path) => path.includes("From agent")));

// Notes moved across the folder's edge leave one vault and join the other.
await run(a, `await app.fileManager.renameFile(app.vault.getFileByPath("Journal.md"), "Agents/Project/Moved in.md");`);
await waitUntil("a note moved into the share reaches C", () => readC("project/Moved in.md") === "private, edited");
await waitUntil("and stays on B, moved", async () => (await read(b, "Agents/Project/Moved in.md")) === "private, edited" && (await read(b, "Journal.md")) === null);
await run(a, `await app.fileManager.renameFile(app.vault.getFileByPath("Agents/Project/From agent.md"), "Out of the share.md");`);
await waitUntil("a note moved out of the share leaves C", () => !existsC("project/From agent.md"));
await waitUntil("and reaches B outside it", async () => (await read(b, "Out of the share.md")) === "written by an agent" && (await read(b, "Agents/Project/From agent.md")) === null);

// Renaming the shared folder on A, with B offline: B follows when back, and C sees nothing change.
const shareId = JSON.parse(onC(`cat ${ROOT}/project/.redsync/config.json`).out).vaultId;
const head = async () => (await json("GET", `/v1/vaults/${shareId}/files`, undefined, tokenC)).headSeq as number;
await settle(a, "A settles before the rename");
const headBefore = await head();
setOnline(false, B_CONTAINER);
await run(a, `await app.fileManager.renameFile(app.vault.getFolderByPath("Agents/Project"), "Agents/Renamed");`);
await waitUntil("A tells the server where the folder is now", async () => (await run<boolean>(a, `return plugin.shares[0].path === "Agents/Renamed" && !plugin.shares[0].moved;`)), 10_000);
await settle(a, "A settles after the rename");
check("the rename uploads nothing again", (await head()) === headBefore, `${headBefore} → ${await head()}`);
writeC("project/After rename.md", "still the same folder on C");
await waitUntil("C's notes arrive in the renamed folder on A", async () => (await read(a, "Agents/Renamed/After rename.md")) === "still the same folder on C");
setOnline(true, B_CONTAINER);
await waitUntil("B renames its folder too when back", async () => (await read(b, "Agents/Renamed/After rename.md")) === "still the same folder on C" && !(await run<boolean>(b, `return !!app.vault.getFolderByPath("Agents/Project");`)), 40_000);

// B starts offline: the cached list keeps a note made in the share out of the vault.
setOnline(false, B_CONTAINER);
await run(b, `await app.plugins.disablePlugin("red-sync"); await app.plugins.enablePlugin("red-sync");`);
await waitUntil("B restarts offline with its shares", async () => (await sharesOn(b)).some((s) => s.path === "Agents/Renamed" && s.running), 10_000);
await run(b, `await app.vault.create("Agents/Renamed/Written offline.md", "from B, offline");`);
await sleep(1500);
setOnline(true, B_CONTAINER);
await waitUntil("a note made in the share while offline reaches C", () => readC("project/Written offline.md") === "from B, offline", 40_000);
if (!ENCRYPTED) check("and not the vault", !(await mainPaths()).some((path) => path.includes("Written offline")));

// One link for two more folders; one process keeps both in sync.
await run(a, `await app.vault.createFolder("Specs"); await app.vault.create("Specs/One.md", "spec"); await app.vault.createFolder("Research"); await app.vault.create("Research/Two.md", "research");`);
await settle(a, "A uploads the new folders");
const both = await run<string>(a, `const s = [await plugin.share("Specs"), await plugin.share("Research")]; await new Promise((r) => setTimeout(r, 500)); return await plugin.linkFor(s);`);
const joinedBoth = onC(`redsync join ${quote(both)} ${ROOT}/multi`);
check("one link joins two folders", joinedBoth.code === 0 && existsC("multi/Specs/.redsync") && existsC("multi/Research/.redsync"), joinedBoth.out.trim());
const before = Number(running());
watch("multi", "multi");
await waitUntil("one process downloads both", () => readC("multi/Specs/One.md") === "spec" && readC("multi/Research/Two.md") === "research", 10_000);
check("in one process", Number(running()) === before + 1, `${running()} watchers`);
writeC("multi/Research/Found.md", "a finding");
await waitUntil("a note in one of them reaches B", async () => (await read(b, "Research/Found.md")) === "a finding");

// A device without support for shared folders is refused by the vault now that it has shares.
const ws = new WebSocket(`${SERVER.replace("http", "ws")}/v1/ws`);
await new Promise((resolve) => (ws.onopen = resolve));
const closed = new Promise<number>((resolve) => (ws.onclose = (event) => resolve(event.code)));
ws.send(JSON.stringify({ type: "hello", vault: joinedA.vault.id, token: joinedA.token, epoch: null, since: 0, protocol: 3, plugin: "0.2.2" }));
check("an older device is refused", (await closed) === 4000);

// Stopping a share: its Linux device is disconnected; the folder is the vault's again on A and B.
const research = await run<string>(a, `return plugin.shares.find((s) => s.path === "Research").record.id;`);
await run(a, `await plugin.stopSharing(plugin.shares.find((s) => s.path === "Research"));`);
await waitUntil("C is told the share stopped, and keeps the other running", () => log("multi").includes("[Research] This device was disconnected") && Number(running()) === before + 1, 40_000);
await waitUntil("B lets go of the share", async () => !(await sharesOn(b)).some((s) => s.path === "Research"), 10_000);
if (!ENCRYPTED) await waitUntil("the folder's notes are in the vault again", async () => (await mainPaths()).includes("Research/Found.md"), 10_000);
await run(b, `await app.vault.modify(app.vault.getFileByPath("Research/Found.md"), "edited after stopping");`);
await waitUntil("and synchronised with it between A and B", async () => (await read(a, "Research/Found.md")) === "edited after stopping");
check("A forgot the share", !(await run<boolean>(a, `return plugin.shareEngines.has(arg);`, research)));

await waitUntil("A, B, and C settle", async () => (await allSynced(a)) && (await allSynced(b)), 10_000);
const errors = [log("project"), log("multi")].join("\n").split("\n").filter((line) => /Synchronisation step failed|Stopped:/.test(line));
check("C's logs have no failed steps", errors.length === 0, errors.slice(0, 3).join(" | "));
for (const page of [a, b]) {
    // A commit caught by a reconnection (after every comparison) is retried once connected: the engine counts it as offline.
    const failed = await run<string[]>(
        page,
        `return plugin.logLines.filter((line) => (line.includes("Synchronisation step failed") && !/not connected|disconnected|cannot be reached/.test(line)) || line.includes("Could not update the shared folders"));`,
    );
    check(`${page === a ? "A" : "B"} has no failed steps`, failed.length === 0, failed.slice(0, 3).join(" | "));
}
stopWatchers();

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed. C's logs: docker compose exec ${CLI_SERVICE} cat /tmp/project.log /tmp/multi.log`);
process.exit(failures === 0 ? 0 : 1);
