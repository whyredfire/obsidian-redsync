#!/usr/bin/env bun
// Red Sync for Linux, without Obsidian: keeps a folder of notes in sync with a vault on a Red Sync server, as one
// more device, with the plug-in's own synchronisation code (plugin/src).
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import manifest from "../../manifest.json" with { type: "json" };
import { plainCodec, type Codec } from "../../plugin/src/codec";
import { type Account, call } from "../../plugin/src/connection";
import { encryptedCodec, openFromLink } from "../../plugin/src/crypto";
import { type Status, SyncEngine } from "../../plugin/src/engine";
import { plain } from "../../plugin/src/log";
import type { Joined } from "../../plugin/src/protocol/Joined";
import { App } from "./obsidian";
import { SqliteState } from "./state";
import { update } from "./update";

const RELEASES = "https://api.github.com/repos/whyredfire/obsidian-redsync/releases/latest";

// The shared code was written for Obsidian's window; its timers are the same here.
Object.assign(globalThis, { window: globalThis });

const USAGE = `Red Sync ${manifest.version}: keeps a folder in sync with a vault on a Red Sync server.

Usage:
  redsync join <setup link> [folder] [--name <device name>] [--merge]
      Joins the vault as a new device, with a setup link from 'Add a device' in Red Sync's settings on
      another device, or a shared folder with a link from 'Share with a Linux device'. A link for several
      shared folders makes one folder for each inside the folder given. The folder must be empty unless
      --merge is given; what it holds is then uploaded.
      For an encrypted vault, the passphrase comes with the link, or from REDSYNC_PASSPHRASE.
  redsync watch [folder...] [--check-all] [--debug]
      Keeps the folders in sync until stopped, in one process. A folder that holds joined folders
      (as a link for several shared folders makes) stands for all of them.
  redsync sync [folder...] [--check-all] [--timeout <seconds>] [--debug]
      Synchronises once, then exits: 0 when everything is in sync, 1 when not.
  redsync update
      Replaces this program with the latest release, when there is a newer one. Restart running
      'redsync watch' processes afterwards.

--check-all compares every file with the server first, as 'Check everything again' does in Obsidian;
it tries again files that were skipped.

The folder is the current one unless given. Names starting with a dot are not synchronised; Red Sync keeps
this device's state in .redsync, and files deleted by other devices go to .trash.`;

interface Config {
    serverUrl: string;
    vaultId: string;
    vaultName: string;
    deviceId: string;
    deviceName: string;
    token: string;
    encrypted: boolean;
    kdfSalt: string | null;
    keyCheck: string | null;
    /** Kept next to the notes it unlocks, which are on this disk unencrypted anyway. */
    passphrase: string | null;
}

const { values: flags, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        name: { type: "string" },
        merge: { type: "boolean" },
        debug: { type: "boolean" },
        timeout: { type: "string" },
        "check-all": { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
    },
});

const stamp = (message: string, label = "") => `${new Date().toISOString()} ${label}${plain(message)}`;
const out = (message: string, label?: string) => console.log(stamp(message, label));
const warn = (message: string, label?: string) => console.error(stamp(message, label));
function fail(message: string, code = 1): never {
    console.error(message);
    process.exit(code);
}

interface SetupLink {
    server: string;
    vault: string;
    code: string;
    key?: string;
    /** For one of several shared folders: its folder's name in Obsidian. */
    name?: string;
}

/** A setup link for a vault or one shared folder, or for several shared folders at once (plugin/src/setup.ts). */
function parseSetupLink(text: string): SetupLink[] | null {
    try {
        const url = new URL(text.trim());
        const server = url.searchParams.get("server")?.replace(/\/+$/, "");
        const shares = url.searchParams.get("shares");
        if (server && shares) {
            const parts = JSON.parse(Buffer.from(shares, "base64url").toString("utf8")) as Omit<SetupLink, "server">[];
            const valid = Array.isArray(parts) && parts.length > 0 && parts.every((part) => part.vault && part.code && part.name);
            return valid ? parts.map((part) => ({ ...part, server })) : null;
        }
        const [vault, code, key] = ["vault", "code", "key"].map((name) => url.searchParams.get(name));
        return server && vault && code ? [{ server, vault, code, ...(key ? { key } : {}) }] : null;
    } catch {
        return null;
    }
}

/** A shared folder's name as a folder here: never hidden, never a path, and not one taken by another in the link. */
function folderName(name: string, taken: Set<string>): string {
    const clean = name.replace(/[/\\\0]/g, "-").replace(/^[.\s]+/, "").trim() || "Shared folder";
    let candidate = clean;
    for (let i = 2; taken.has(candidate); i++) candidate = `${clean} ${i}`;
    taken.add(candidate);
    return candidate;
}

const stateDir = (folder: string) => join(folder, ".redsync");
const configFile = (folder: string) => join(stateDir(folder), "config.json");
const saveConfig = (folder: string, config: Config) => writeFileSync(configFile(folder), JSON.stringify(config, null, 2), { mode: 0o600 });

async function joinVault(text: string, folder: string): Promise<void> {
    const links = parseSetupLink(text);
    if (!links) fail("This is not a Red Sync setup link. Create one with 'Add a device' in Red Sync's settings on another device.", 2);
    if (links.length === 1 && !links[0].name) return joinOne(links[0], folder);
    // Several shared folders: one folder each, side by side, all kept in sync by one 'redsync watch <folder>'.
    mkdirSync(folder, { recursive: true });
    const taken = new Set<string>();
    const folders = links.map((link) => join(folder, folderName(link.name!, taken)));
    for (const [i, link] of links.entries()) {
        if (!existsSync(configFile(folders[i]))) await joinOne(link, folders[i]);
        else console.log(`${folders[i]} already synchronises a vault; skipped.`);
    }
}

async function joinOne(link: SetupLink, folder: string): Promise<void> {
    mkdirSync(folder, { recursive: true });
    if (existsSync(configFile(folder))) fail(`${folder} already synchronises a vault.`);
    const visible = readdirSync(folder).filter((name) => !name.startsWith("."));
    if (visible.length > 0 && !flags.merge) {
        fail(`${folder} is not empty. Choose an empty folder, or add --merge to upload what it holds to the vault.`, 2);
    }
    const deviceName = flags.name?.trim() || hostname();
    const joined = await call<Joined>(link.server, "POST", `/vaults/${link.vault}/devices`, { json: { code: link.code, deviceName } }).catch((error) =>
        fail(`Could not join the vault: ${error instanceof Error ? error.message : String(error)}`),
    );
    const { vault } = joined;
    // Saved before the passphrase is checked: the setup link works only once.
    mkdirSync(stateDir(folder), { recursive: true, mode: 0o700 });
    const config: Config = {
        serverUrl: link.server,
        vaultId: vault.id,
        vaultName: vault.name,
        deviceId: joined.deviceId,
        deviceName,
        token: joined.token,
        encrypted: vault.encrypted,
        kdfSalt: vault.kdfSalt,
        keyCheck: vault.keyCheck,
        passphrase: null,
    };
    saveConfig(folder, config);
    if (vault.encrypted) {
        let passphrase = link.key && joined.sealed ? await openFromLink(link.key, joined.sealed).catch(() => null) : null;
        passphrase ??= process.env.REDSYNC_PASSPHRASE ?? null;
        if (!passphrase || !(await encryptedCodec(passphrase, vault.kdfSalt!, vault.keyCheck!).then(() => true, () => false))) {
            fail(`Joined ${vault.name} as ${deviceName}, but the vault's passphrase is ${passphrase ? "wrong" : "missing"}. Set REDSYNC_PASSPHRASE to it and run 'redsync sync'.`);
        }
        saveConfig(folder, { ...config, passphrase });
    }
    console.log(`Joined ${vault.name} as ${deviceName}. Run 'redsync watch ${folder}' to keep the folder in sync.`);
}

/** One engine per folder: a second would be the same device twice. */
function lock(folder: string): void {
    const file = join(stateDir(folder), "lock");
    const alive = (pid: number) => {
        try {
            process.kill(pid, 0);
            return true;
        } catch (error) {
            return (error as { code?: string }).code === "EPERM";
        }
    };
    try {
        writeFileSync(file, String(process.pid), { flag: "wx" });
    } catch {
        const pid = Number(readFileSync(file, "utf8"));
        if (pid && pid !== process.pid && alive(pid)) fail(`Red Sync already runs on ${folder} (process ${pid}).`);
        writeFileSync(file, String(process.pid));
    }
    process.on("exit", () => rmSync(file, { force: true }));
}

/** The folders to keep in sync: each one given, or the joined folders inside it (from a link for several shares). */
function foldersOf(given: string[]): string[] {
    const folders: string[] = [];
    for (const folder of given.map((arg) => resolve(arg))) {
        if (existsSync(configFile(folder))) {
            folders.push(folder);
            continue;
        }
        const joined = existsSync(folder)
            ? readdirSync(folder, { withFileTypes: true })
                  .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && existsSync(configFile(join(folder, entry.name))))
                  .map((entry) => join(folder, entry.name))
            : [];
        if (joined.length === 0) fail(`${folder} is not set up. Join a vault first: redsync join <setup link> ${folder}`, 2);
        folders.push(...joined);
    }
    return [...new Set(folders)];
}

/** One folder kept in sync: its engine, and what a single run waits for. */
interface Running {
    folder: string;
    engine: SyncEngine;
    state: SqliteState;
    status: Status;
    /** The server's newest change when this folder's device connected: a single run is done once it has caught up to it. */
    head: number;
    app: App;
}

async function run(folders: string[], once: boolean): Promise<void> {
    const running = new Map<string, Running>();
    // Several folders: each line says which.
    const labelOf = (folder: string) => (folders.length > 1 ? `[${folder.slice(folder.lastIndexOf(sep) + 1)}] ` : "");
    const stop = (code: number) => {
        for (const { engine } of running.values()) engine.stop();
        process.exit(code);
    };
    process.on("SIGINT", () => stop(0));
    process.on("SIGTERM", () => stop(0));

    for (const folder of folders) {
        const label = labelOf(folder);
        const config = JSON.parse(readFileSync(configFile(folder), "utf8")) as Config;
        lock(folder);
        let codec: Codec = plainCodec;
        if (config.encrypted) {
            const passphrase = config.passphrase ?? process.env.REDSYNC_PASSPHRASE ?? "";
            codec = await encryptedCodec(passphrase, config.kdfSalt!, config.keyCheck!).catch(() =>
                fail(`${label}The vault's passphrase is ${passphrase ? "wrong" : "missing"}. Set REDSYNC_PASSPHRASE to it.`),
            );
            if (config.passphrase !== passphrase) saveConfig(folder, { ...config, passphrase });
        }

        const app = new App(folder);
        const state = SqliteState.open(join(stateDir(folder), "state.db"));
        const account: Account = { serverUrl: config.serverUrl, vaultId: config.vaultId, deviceId: config.deviceId, token: config.token, plugin: manifest.version };
        let shown = "";
        const entry = { folder, state, status: { state: "offline", pending: 0 } as Status, head: -1, app } as Running;
        entry.engine = new SyncEngine(app, account, state, codec, {
            log: (message) => out(message, label),
            debug: (message) => {
                const connected = /the server is at change (\d+)/.exec(message);
                if (connected) entry.head = Math.max(entry.head, Number(connected[1]));
                if (flags.debug) out(message, label);
            },
            notice: (message) => warn(message, label),
            status: (next) => {
                entry.status = next;
                // Synced and syncing alternate with every change: only going online, offline, or failing is shown.
                const text = "reason" in next ? `Sync ${next.state}: ${next.reason}` : next.state === "offline" ? "Offline." : "Synchronised.";
                if (text !== shown && !flags.debug) out(text, label);
                shown = text;
                // Stopped means this version and the server cannot work together: waiting would not change that.
                if (next.state === "stopped") stop(1);
            },
            revoked: () => {
                // A shared folder that was stopped, or a device that was disconnected: the other folders carry on.
                warn("This device was disconnected from the vault. Join it again with a new setup link.", label);
                entry.engine.stop();
                running.delete(folder);
                if (running.size === 0) process.exit(3);
            },
        });
        running.set(folder, entry);
        app.vault.on((file) => entry.engine.onLocalChange(file));
        entry.engine.start();
        if (flags["check-all"]) entry.engine.checkAll();
    }

    if (once) {
        const limit = Date.now() + Number(flags.timeout ?? 300) * 1000;
        let settledSince = 0;
        for (;;) {
            await Bun.sleep(200);
            const all = [...running.values()];
            if (all.some(({ status }) => status.state === "stopped" || status.state === "failing")) stop(1);
            // Quiet for longer than local changes wait before they are uploaded.
            const done = all.every(({ status, head, state }) => status.state === "synced" && status.pending === 0 && head >= 0 && state.cursor.seq >= head);
            settledSince = done ? settledSince || Date.now() : 0;
            if (settledSince && Date.now() - settledSince > 2500) stop(0);
            if (Date.now() > limit) {
                warn(`Not in sync after ${flags.timeout ?? 300} s (${all.map(({ status }) => status.state).join(", ")}).`);
                stop(1);
            }
        }
    }

    // The watcher only says when to look; the comparison with the disk decides what changed. Looking every minute
    // as well catches what a watcher can miss (a full event queue, a network file system).
    for (const { folder, app } of running.values()) {
        let timer: Timer | undefined;
        const rescan = () => {
            const entry = running.get(folder);
            if (!entry) return;
            try {
                for (const [, file] of app.vault.rescan()) entry.engine.onLocalChange(file);
            } catch (error) {
                warn(`Stopped: ${error instanceof Error ? error.message : String(error)}`, labelOf(folder));
                stop(1);
            }
        };
        watch(folder, { recursive: true }, (_event, name) => {
            if (name && String(name).split(sep).some((part) => part.startsWith("."))) return;
            clearTimeout(timer);
            timer = setTimeout(rescan, 200);
        });
        setInterval(rescan, 60_000);
    }
}

const [command, ...rest] = positionals;
if (flags.version) {
    console.log(manifest.version);
} else if (flags.help || !command) {
    console.log(USAGE);
} else if (command === "join") {
    if (!rest[0]) fail(USAGE, 2);
    await joinVault(rest[0], resolve(rest[1] ?? "."));
} else if (command === "update") {
    await update(RELEASES, realpathSync(process.execPath), manifest.version).then(console.log, (error: Error) => fail(error.message));
} else if (command === "watch" || command === "sync") {
    await run(foldersOf(rest.length ? rest : ["."]), command === "sync");
} else {
    fail(USAGE, 2);
}
