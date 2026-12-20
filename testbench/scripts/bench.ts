import { execFileSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";

import { chromium } from "playwright-core";
import type { Page } from "playwright-core";

export const SERVER = "http://127.0.0.1:47380";

/** Which pair of devices (compose.yaml): 1 unless LANE says otherwise, as scripts/all.ts does to run suites side by side. */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

declare global {
  interface Window {
    app: {
      plugins: {
        plugins: { "red-sync"?: object };
        isEnabled: () => boolean;
        setEnable: (enabled: boolean) => Promise<void>;
        enablePluginAndSave: (id: string) => Promise<void>;
      };
      setting: { open: () => void; openTabById: (id: string) => void };
    };
    require: (module: "os") => { hostname: () => string };
  }
}

export const LANE = Number(process.env.LANE ?? 1);
const lane = LANE === 1 ? "" : String(LANE);

export const DEVTOOLS = {
  a: 47_391 + 20 * (LANE - 1),
  b: 47_392 + 20 * (LANE - 1),
};

export const A_SERVICE = `obsidian-a${lane}`;
export const B_SERVICE = `obsidian-b${lane}`;
export const SERVER_FROM_DEVICES = "http://server:8080";
export const B_CONTAINER = `redsync-testbench-${B_SERVICE}-1`;

/** Device C, the Linux client without Obsidian (scripts/cli.ts). */
export const CLI_SERVICE = `cli${lane}`;
export const SYNC_NETWORK = "redsync-testbench_sync";

export const compose = (...args: string[]) =>
  execFileSync("docker", ["compose", ...args], { encoding: "utf-8" });

export const sleep = (ms: number) => setTimeout(ms);

export const setOnline = (online: boolean, container = B_CONTAINER) =>
  execFileSync(
    "docker",
    ["network", online ? "connect" : "disconnect", SYNC_NETWORK, container],
    { stdio: "pipe" }
  );

const serviceAt = (port: number) => {
  const portLane = Math.floor((port - 47_391) / 20) + 1;

  return `obsidian-${(port - 47_391) % 20 === 0 ? "a" : "b"}${portLane === 1 ? "" : portLane}`;
};

const ensureReachesOwnContainer = async (page: Page, port: number) => {
  const host = await page.evaluate(() => window.require("os").hostname());

  const service = serviceAt(port);

  if (!compose("ps", "-q", service).startsWith(host)) {
    throw new Error(
      `port ${port} reaches another container than ${service}: docker compose --profile parallel up -d --force-recreate ${service}`
    );
  }

  return page;
};

/** The device's vault window; a container that has just started gets a minute to open it. */
export const device = async (port: number) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- retries until the container has opened its vault
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);

      const page = browser
        .contexts()
        .flatMap((c) => c.pages())
        .find((p) => p.url().includes("index.html"));

      if (page) {
        return ensureReachesOwnContainer(page, port);
      }

      // oxlint-disable-next-line no-await-in-loop -- retries until the container has opened its vault
      await browser.close();
    } catch (error) {
      if (attempt >= 30) {
        throw error;
      }
    }

    if (attempt >= 30) {
      throw new Error(`no vault window on port ${port}`);
    }

    // oxlint-disable-next-line no-await-in-loop -- retries until the container has opened its vault
    await sleep(2000);
  }
};

/** Runs `body` in Obsidian with `app` and the plug-in in scope. */
export const run = <T>(page: Page, body: string, arg?: Json) =>
  page.evaluate<T, readonly [string, unknown]>(
    ([source, input]) => {
      const { app } = window;
      const plugin = app.plugins.plugins["red-sync"];

      // oxlint-disable-next-line no-new-func -- the bench sends each step as source code to run inside Obsidian
      return new Function(
        "app",
        "plugin",
        "arg",
        `return (async () => { ${source} })()`
      )(app, plugin, input);
    },
    [body, arg] as const
  );

/** What a device shows for `path`: the editor's text when open, else the file; null when missing. */
export const read = (page: Page, path: string) =>
  run<string | null>(
    page,
    `
        const file = app.vault.getFileByPath(arg);
        if (!file) return null;
        for (const leaf of app.workspace.getLeavesOfType("markdown")) if (leaf.view.file?.path === arg && leaf.view.getMode() === "source") return leaf.view.editor.getValue();
        // Synchronisation may delete it at this very moment.
        return app.vault.read(file).catch(() => null);`,
    path
  );

/** Every text file of a device with its content, as the user sees it. */
export const snapshot = (page: Page) =>
  run<Record<string, string>>(
    page,
    `
        const out = {};
        const open = new Map(app.workspace.getLeavesOfType("markdown").map((leaf) => [leaf.view.file?.path, leaf.view.editor]));
        for (const file of app.vault.getFiles()) out[file.path] = open.get(file.path)?.getValue() ?? (await app.vault.read(file).catch(() => "(vanished)"));
        for (const folder of app.vault.getAllFolders()) out[folder.path + "/"] = "(folder)";
        return out;`
  );

export const json = async (
  method: string,
  path: string,
  body?: Json,
  token?: string
) => {
  const headers = new Headers({ "content-type": "application/json" });

  if (token) {
    headers.set("authorization", `Bearer ${token}`);
  }

  const response = await fetch(SERVER + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) {
    throw new Error(
      `${method} ${path}: ${response.status} ${await response.text()}`
    );
  }

  return response.json();
};

/** Loads the current build on both devices, disconnects them, and empties their vaults. */
export const resetDevices = async (pages: Page[]) => {
  try {
    setOnline(true);
  } catch {
    // oxlint-disable-next-line no-empty -- B is already connected
  }

  // oxlint-disable no-await-in-loop -- one device at a time, as a user would
  for (const page of pages) {
    const trustOnFirstStart = page.getByRole("button", {
      name: "Trust author and enable plugins",
    });

    if (await trustOnFirstStart.isVisible()) {
      await trustOnFirstStart.click();
    }

    await run(
      page,
      `
            // Dialogues and notices left by an earlier run would cover what this run clicks.
            document.querySelectorAll(".modal-container, .notice").forEach((element) => element.remove());
            if (!app.plugins.isEnabled()) await app.plugins.setEnable(true);
            app.saveLocalStorage("red-sync-settings", null);
            await app.plugins.disablePlugin("red-sync");
            await app.plugins.enablePlugin("red-sync");
            app.workspace.getLeavesOfType("markdown").forEach((leaf) => leaf.detach());
            for (const child of [...app.vault.getRoot().children]) await app.vault.delete(child, true);`
    );
  }
  // oxlint-enable no-await-in-loop
};

/** A new user with an invite code. */
export const newInvite = () => {
  const output = compose(
    "exec",
    "server",
    "redsync-server",
    "user",
    "add",
    `bench${LANE}-${Date.now()}`
  );

  const invite = output.match(/[0-9A-Z]{4}(?:-[0-9A-Z]{4}){3}/u)?.[0];

  if (!invite) {
    throw new Error(`no invite code in: ${output}`);
  }

  return invite;
};

/** Creates an unencrypted vault for A and joins B to it through the API. */
export const connectThroughApi = async (a: Page, b: Page) => {
  const joinedA = await json("POST", "/v1/vaults", {
    invite: newInvite(),
    name: "Bench",
    deviceName: "Device A",
    encrypted: false,
  });

  const vault = joinedA.vault.id;

  const { code } = await json(
    "POST",
    `/v1/vaults/${vault}/enrolments`,
    undefined,
    joinedA.token
  );

  const joinedB = await json("POST", `/v1/vaults/${vault}/devices`, {
    code,
    deviceName: "Device B",
  });

  await run(a, "await plugin.connect(...arg)", [
    SERVER_FROM_DEVICES,
    joinedA,
    "Device A",
  ]);
  await run(b, "await plugin.connect(...arg)", [
    SERVER_FROM_DEVICES,
    joinedB,
    "Device B",
  ]);
};

export const synced = (page: Page) =>
  run<boolean>(page, `return plugin.status.state === "synced";`);
