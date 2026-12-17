import { MarkdownView, normalizePath, parseYaml, type App, type Editor, type EditorChange, type TAbstractFile, TFile, TFolder } from "obsidian";
import DiffMatchPatch from "diff-match-patch";
import type { Codec, Meta } from "./codec";
import { type Account, Server, ServerError, Socket } from "./connection";
import { conflictedCopyPath, isText, mergeFile, toData, toText } from "./merge";
import type { CommitOp } from "./protocol/CommitOp";
import type { CommitResult } from "./protocol/CommitResult";
import type { Change } from "./protocol/Change";
import type { FileEntry } from "./protocol/FileEntry";
import type { ServerMessage } from "./protocol/ServerMessage";
import type { VersionEntry } from "./protocol/VersionEntry";
import { named } from "./log";
import type { SyncState } from "./state";

/** A local change is uploaded once typing pauses this long… */
const IDLE_MS = 1000;
/** …or after this long of continuous typing. */
const MAX_DELAY_MS = 3000;
/** More files than this, and this share of the vault, gone at once is not passed on as deletions. */
const MASS_DELETION_FILES = 20;
const MASS_DELETION_SHARE = 0.25;
/** Paths per commit, and uploads at once, so a first sync of thousands of files is not one round trip per file. */
const BATCH = 50;
const PARALLEL_UPLOADS = 6;
/** A file that fails this many times in a row is skipped; a step that does is reported as failing. */
const FAILURES_ALLOWED = 3;

/** Folders are synchronised as entries of their own, their path ending in "/", so empty ones reach other devices too. */
const isFolder = (path: string) => path.endsWith("/");
/** A file outside the vault that Obsidian has open ("file:/…"): never uploaded, and never written when it comes from elsewhere. */
const isOutside = (path: string) => path.startsWith("file:");

type Changes = Extract<ServerMessage, { type: "changes" }>;

export type Status =
    | { state: "synced" | "syncing" | "offline"; pending: number }
    | { state: "failing"; reason: string; pending: number }
    | { state: "stopped"; reason: string };

interface Local {
    data: ArrayBuffer;
    /** The file on disk, which lags the editor while typing. */
    mtime: number;
    size: number;
}

/** A local change ready to commit. */
interface Prepared {
    path: string;
    baseBlob: string | null;
    local: Local | null;
    blobId: string | null;
    op: CommitOp;
}

/** The version a path should end up at, as told by the server. */
interface Remote {
    version: number;
    blobId: string | null;
    meta: string;
}

export interface EngineHooks {
    log(message: string): void;
    /** Every change and upload; recorded only with 'Detailed log' on. */
    debug(message: string): void;
    notice(message: string): void;
    status(status: Status): void;
    /** The server refused this device: revoked, or its owner removed. */
    revoked(): void;
    /** The vault's shared folders changed on the server. */
    sharesChanged?(): void;
}

export class SyncEngine {
    private readonly server: Server;
    private readonly socket: Socket;
    private queue: Promise<void> = Promise.resolve();
    private running = 0;
    /** Local changes waiting for typing to pause. */
    private debounced = new Map<string, { first: number; timer: number }>();
    /** Paths to upload when connected. */
    private waiting = new Set<string>();
    private epoch: string | null;
    /** On macOS, Windows, and most phones, "Note.md" and "note.md" are the same file. */
    private caseInsensitive = false;
    private flushTimer?: number;
    /** When each open note was last typed in. */
    private lastTyped = new Map<string, number>();
    /** Changes received and not yet applied. */
    private incoming: Changes[] = [];
    /** Files the server refused as too large, by path, with the mtime and size they had: not offered again until they change. */
    private tooLarge = new Map<string, string>();
    /** The notice that storage on the server is full was shown; once per start is enough. */
    private storageFullSaid = false;
    private deprecatedSaid = false;
    /** Steps failed in a row for a reason other than the connection, and the last reason. */
    private failedSteps = 0;
    private failure = "";
    /** Failures in a row of writing a file here. */
    private fileFailures = new Map<string, number>();
    /** The server speaks another protocol version: stopped until one of them is updated. */
    private unsupported = false;
    /** The state last reported, to record changes of it. */
    private reported?: Status["state"];
    /** Stopped (a shared folder renamed or let go, sync paused): what was under way fails, and is not worth reporting. */
    private stopped = false;
    /** Downloads started a few files ahead of the one being applied. */
    private prefetched = new Map<string, Promise<ArrayBuffer>>();

    constructor(
        private readonly app: App,
        readonly account: Account,
        private readonly state: SyncState,
        private readonly codec: Codec,
        private readonly hooks: EngineHooks,
        /**
         * Whether a path of the vault is this engine's to synchronise. With shared folders, each folder is synchronised
         * by an engine of its own and the vault's engine leaves it alone (docs/shared-folders.md). Read at every use, as
         * the folders can change while running.
         */
        private readonly owns: (path: string) => boolean = () => true,
    ) {
        this.server = new Server(account);
        this.epoch = state.cursor.epoch;
        this.socket = new Socket(account, () => this.state.cursor, {
            message: (message) => {
                switch (message.type) {
                    case "welcome":
                        this.hooks.debug(`Connected: the server is at change ${message.headSeq}, this device at ${this.state.cursor.seq}.`);
                        // The server resends everything after the cursor: drop what an earlier connection left.
                        this.incoming.length = 0;
                        if (message.deprecated && !this.deprecatedSaid) {
                            this.deprecatedSaid = true;
                            this.hooks.notice("Red Sync: your server will soon stop working with this version of Red Sync. Update Red Sync on this device.");
                        }
                        if (this.state.cursor.epoch === null) {
                            this.enqueue(() => this.reconcile());
                        } else {
                            this.epoch = message.epoch;
                            this.flush();
                        }
                        break;
                    case "changes":
                        // Changes arrive one message per commit; collect them so a burst is applied as one batch.
                        if (this.incoming.length === 0) this.enqueue(() => this.applyChanges(this.incoming.splice(0)));
                        this.incoming.push(message);
                        break;
                    case "reset":
                        this.hooks.log("The server's history changed; comparing every file with it.");
                        this.enqueue(() => this.reconcile());
                        break;
                    case "sharesChanged":
                        this.hooks.sharesChanged?.();
                        break;
                }
                this.report();
            },
            closed: (code) => {
                if (code === 4001 || code === 4003) {
                    this.hooks.revoked();
                } else if (code === 4000) {
                    this.unsupported = true;
                    this.hooks.notice("Red Sync: this device and the server run different versions of Red Sync. Update both to the latest release.");
                    this.report();
                } else {
                    this.report();
                }
            },
            debug: (message) => this.hooks.debug(message),
        });
    }

    start(): void {
        this.enqueue(async () => {
            this.caseInsensitive = await this.detectCaseInsensitive();
            await this.scan();
        });
        this.socket.start();
        this.report();
    }

    stop(): void {
        this.stopped = true;
        this.socket.stop();
        for (const { timer } of this.debounced.values()) window.clearTimeout(timer);
        this.debounced.clear();
        this.state.close();
    }

    /** Compares every file with the server, from the settings page. */
    checkAll(): void {
        this.enqueue(() => this.reconcile());
    }

    /** When the network returns or the app comes to the foreground: check the connection now. */
    wake(): void {
        this.socket.wake();
    }

    /** This path's earlier versions on the server, newest first. */
    async versions(path: string): Promise<VersionEntry[]> {
        return this.server.versions(await this.codec.pathId(path));
    }

    /** One version's content, decrypted. */
    async versionData(blobId: string): Promise<ArrayBuffer> {
        return this.codec.decodeBlob(await this.server.getBlob(blobId));
    }

    /** Puts an earlier version back; like any edit, it is uploaded as the newest version. */
    async restore(path: string, data: ArrayBuffer): Promise<void> {
        await this.writeLocal(path, data);
    }

    // Local changes.

    onLocalChange(file: TAbstractFile, oldPath?: string): void {
        if (file instanceof TFile) {
            if (oldPath) this.touch(oldPath);
            this.touch(file.path);
        } else if (file instanceof TFolder) {
            // A folder was renamed or deleted: everything under its old and new paths.
            for (const folder of [oldPath ?? file.path, file.path]) {
                for (const path of this.state.files.keys()) if (path.startsWith(`${folder}/`)) this.touch(path);
            }
            for (const child of this.app.vault.getFiles()) if (child.path.startsWith(`${file.path}/`)) this.touch(child.path);
            // The folder itself (also when just created) and the folders inside it.
            for (const child of this.app.vault.getAllFolders()) if (`${child.path}/`.startsWith(`${file.path}/`)) this.touch(`${child.path}/`);
        }
    }

    onEditorChange(path: string): void {
        this.lastTyped.set(path, Date.now());
        this.touch(path);
    }

    private touch(path: string): void {
        if (!this.owns(path)) return;
        const now = Date.now();
        const previous = this.debounced.get(path);
        window.clearTimeout(previous?.timer);
        const first = previous?.first ?? now;
        const timer = window.setTimeout(
            () => {
                this.debounced.delete(path);
                this.waiting.add(path);
                this.scheduleFlush();
            },
            Math.max(0, Math.min(IDLE_MS, first + MAX_DELAY_MS - now)),
        );
        this.debounced.set(path, { first, timer });
        this.report();
    }

    /** Many timers fire together after a burst of changes; one flush shortly after collects them into batches. */
    private scheduleFlush(): void {
        if (this.flushTimer !== undefined) return;
        this.flushTimer = window.setTimeout(() => {
            this.flushTimer = undefined;
            this.flush();
        }, 50);
    }

    /** Queues every waiting path, if connected. */
    private flush(): void {
        if (!this.socket.connected || this.state.cursor.epoch === null) return;
        const paths = [...this.waiting];
        this.waiting.clear();
        for (let i = 0; i < paths.length; i += BATCH) {
            const batch = paths.slice(i, i + BATCH);
            this.enqueue(async () => {
                try {
                    await this.uploadBatch(batch);
                } catch (error) {
                    for (const path of batch) this.waiting.add(path);
                    throw error;
                }
            });
        }
    }

    private enqueue(task: () => Promise<void>): void {
        this.running++;
        this.report();
        const previous = this.queue;
        this.queue = (async () => {
            await previous;
            try {
                await task();
                this.failedSteps = 0;
            } catch (error) {
                if (this.stopped) return;
                this.hooks.log(`Synchronisation step failed: ${String(error)}`);
                if (error instanceof Error && error.stack) this.hooks.debug(error.stack);
                // Losing the connection is shown as offline, and retried once it is back.
                if (!(error instanceof ServerError && error.status === 0)) {
                    this.failure = error instanceof Error ? error.message : String(error);
                    // A full server has its own notice.
                    const full = error instanceof ServerError && error.code === "quotaExceeded";
                    if (++this.failedSteps === FAILURES_ALLOWED && !full) {
                        this.hooks.notice(`Red Sync: synchronisation keeps failing (${this.failure}). The log in Red Sync's settings has the details.`);
                    }
                }
            } finally {
                this.running--;
                this.report();
            }
        })();
    }

    private report(): void {
        // A stopped engine's last steps finish after it was replaced; its status is no longer anyone's.
        if (this.stopped) return;
        const pending = this.running + this.waiting.size + this.debounced.size;
        const status: Status = this.unsupported
            ? { state: "stopped", reason: "Update Red Sync on this device and the server." }
            : this.failedSteps >= FAILURES_ALLOWED
              ? { state: "failing", reason: this.failure, pending }
              : { state: !this.socket.connected ? "offline" : pending > 0 ? "syncing" : "synced", pending };
        // Synced and syncing alternate with every edit: only going online, offline, or stopping is recorded.
        const state = status.state === "syncing" ? "synced" : status.state;
        if (state !== this.reported) this.hooks.debug(`Status: ${status.state}.`);
        this.reported = state;
        this.hooks.status(status);
    }

    /** Every path this device has synchronised, deleted ones included. */
    paths(): Iterable<string> {
        return this.state.files.keys();
    }

    /** Finds files changed while Obsidian was closed. */
    private async scan(): Promise<void> {
        for (const file of this.app.vault.getFiles()) {
            if (!this.owns(file.path)) continue;
            const entry = this.state.get(file.path);
            if (!entry || entry.blobId === null || entry.mtime !== file.stat.mtime || entry.size !== file.stat.size) {
                this.waiting.add(file.path);
            }
        }
        for (const folder of this.app.vault.getAllFolders()) {
            if (this.owns(`${folder.path}/`) && !this.state.get(`${folder.path}/`)?.blobId) this.waiting.add(`${folder.path}/`);
        }
        const missing = [...this.state.files].filter(([path, entry]) => entry.blobId !== null && !this.exists(path));
        this.hooks.debug(`Start-up scan: ${this.waiting.size} changed while Obsidian was closed, ${missing.length} missing.`);
        if (this.massDeletion(missing.length)) {
            this.hooks.notice(
                `Red Sync: ${missing.length} synchronised files are missing from this vault, so they were not deleted on your other devices. To bring them back, select 'Check everything again' in Red Sync's settings.`,
            );
        } else {
            for (const [path] of missing) this.waiting.add(path);
        }
        this.flush();
    }

    /**
     * Commits the paths together; contents the server reports missing are uploaded and committed again. Asking
     * first (HEAD) would save nothing, and Obsidian's HTTP client on Android fails on bodiless answers.
     */
    private async uploadBatch(paths: string[]): Promise<void> {
        const started = Date.now();
        const prepared = (await inParallel(paths, PARALLEL_UPLOADS, (path) => this.prepare(path))).filter((p): p is Prepared => p !== null);
        if (prepared.length === 0) return;
        const results = await this.socket.commit(prepared.map((p) => p.op));
        const missing = prepared.filter((_, i) => results[i].status === "missingBlob");
        const refused = new Set<Prepared>();
        await inParallel(missing, PARALLEL_UPLOADS, async (p) => {
            try {
                await this.server.putBlob(p.blobId!, await this.codec.encodeBlob(p.local!.data));
            } catch (error) {
                if (error instanceof ServerError && error.code === "tooLarge") return void refused.add(p);
                if (error instanceof ServerError && error.code === "quotaExceeded" && !this.storageFullSaid) {
                    this.storageFullSaid = true;
                    this.hooks.notice("Red Sync: storage on the server is full, so changes on this device are not uploaded. Ask the server's owner for more.");
                }
                throw error;
            }
        });
        const uploaded = missing.filter((p) => !refused.has(p));
        if (uploaded.length > 0) {
            const retried = await this.socket.commit(uploaded.map((p) => p.op));
            uploaded.forEach((p, i) => (results[prepared.indexOf(p)] = retried[i]));
        }
        for (const p of refused) {
            this.tooLarge.set(p.path, stamp(p.local!));
            this.hooks.notice(`Red Sync: ${named(p.path)} is larger than the server accepts, so it stays on this device only.`);
        }
        for (const [i, p] of prepared.entries()) {
            if (!refused.has(p)) await this.handleResult(p.path, p.baseBlob, p.local, p.blobId, results[i]);
        }
        this.hooks.debug(`Uploaded ${prepared.length} of ${paths.length} paths, ${uploaded.length} with new content, ${refused.size} refused (${Date.now() - started} ms).`);
    }

    /** The commit for a changed path; null when the path matches the last sync. */
    private async prepare(path: string): Promise<Prepared | null> {
        if (this.skips(path)) return null;
        // shortcut: forgotten when Obsidian restarts, so a refused file is offered once per start; have the server announce its limit if that costs too much.
        const stat = this.app.vault.getFileByPath(path)?.stat;
        if (stat && this.tooLarge.get(path) === stamp(stat)) return null;
        const entry = this.state.get(path);
        const local = await this.readLocal(path);
        let blobId: string | null = null;
        if (local) {
            blobId = await this.codec.blobId(local.data);
            if (entry?.blobId === blobId) {
                if (entry.mtime !== local.mtime || entry.size !== local.size) await this.remember(path, entry.version, blobId);
                return null;
            }
        } else if (!entry || entry.blobId === null) {
            return null;
        }
        const meta = await this.codec.encodeMeta({ path, mtime: local?.mtime ?? Date.now(), size: local?.data.byteLength ?? 0 });
        const op = { pathId: await this.codec.pathId(path), baseVersion: entry?.version ?? 0, blobId, meta };
        return { path, baseBlob: entry?.blobId ?? null, local, blobId, op };
    }

    private async handleResult(path: string, baseBlob: string | null, local: Local | null, blobId: string | null, result: CommitResult) {
        this.hooks.debug(`Commit ${named(path)} (${short(blobId)} on ${short(baseBlob)}): ${result.status}${"version" in result ? ` version ${result.version}` : ""}.`);
        switch (result.status) {
            case "ok":
                await this.remember(path, result.version, blobId);
                break;
            case "missingBlob":
                this.waiting.add(path);
                break;
            case "conflict":
                await this.resolve(path, baseBlob, local, result);
                break;
        }
    }

    // Remote changes.

    private async applyChanges(messages: Changes[]): Promise<void> {
        const changes = messages.flatMap((message) => message.items);
        // Only the last change to a path in a burst is applied: downloading the versions before it would be wasted.
        const last = new Map(changes.map((change) => [change.pathId, change.seq]));
        const todo = changes.filter(
            (change) => change.seq > this.state.cursor.seq && change.deviceId !== this.account.deviceId && last.get(change.pathId) === change.seq,
        );
        let next = 0;
        let applied = this.state.cursor.seq;
        const started = Date.now();
        try {
            for (const message of messages) {
                if (message.upTo <= applied) continue;
                if (message.after > applied) {
                    // Changes are missing (an earlier batch failed): have the server send everything after the cursor again.
                    this.hooks.debug(`Changes after ${applied} are missing (these follow ${message.after}): reconnecting.`);
                    this.socket.restart();
                    return;
                }
                for (const change of message.items) {
                    if (change === todo[next]) {
                        this.prefetch(todo.slice(next, next + PARALLEL_UPLOADS).map((c) => c.blobId));
                        next++;
                        await this.applyChange(change);
                        if (change.blobId) this.prefetched.delete(change.blobId);
                    }
                    applied = Math.max(applied, change.seq);
                }
                applied = message.upTo;
            }
            if (todo.length > 0) this.hooks.debug(`Applied ${todo.length} of ${changes.length} changes, up to ${applied} (${Date.now() - started} ms).`);
        } catch (error) {
            this.hooks.debug(`Applying changes failed at ${applied}.`);
            this.socket.retry();
            throw error;
        } finally {
            this.prefetched.clear();
            // Saved once per batch: re-applying a change after a crash finds the file already up to date.
            if (applied > this.state.cursor.seq) {
                await this.state.setCursor({ epoch: this.epoch, seq: applied });
                this.socket.reportApplied();
            }
        }
    }

    private async applyChange(change: Change): Promise<void> {
        const path = await this.pathOf(change.meta);
        // A name this device cannot hold was never here, so its deletion has nothing to do.
        if (this.skips(path) || (change.blobId === null && !this.canHold(path))) return;
        const entry = this.state.get(path);
        // Already past this version (learnt from a conflict answer or the listing): replaying it would undo newer changes.
        if (entry && change.version <= entry.version) return;
        const local = await this.readLocal(path);
        const localId = local ? await this.codec.blobId(local.data) : null;
        this.hooks.debug(`Change ${change.seq}: ${named(path)} version ${change.version} (${short(change.blobId)}); here version ${entry?.version} (${short(entry?.blobId)}), file ${short(localId)}.`);
        await this.unlessUnavailable(path, async () => {
            if (localId === change.blobId) {
                await this.remember(path, change.version, change.blobId);
            } else if ((entry?.blobId ?? null) === localId) {
                await this.takeRemote(path, change, local);
            } else {
                await this.resolve(path, entry?.blobId ?? null, local, change);
            }
        });
    }

    /**
     * A file this device cannot hold (a name its system refuses, or a write that keeps failing) or the server cannot
     * send (lost, or over a limit lowered since it was stored) is skipped with a notice rather than holding up every
     * change after it; 'Check everything again' tries it again.
     */
    private async unlessUnavailable(path: string, work: () => Promise<void>, attempts = FAILURES_ALLOWED): Promise<void> {
        if (!this.canHold(path)) {
            this.hooks.notice(`Red Sync: ${named(path)} has a name this device cannot use, so it was skipped. Rename it on the device it came from.`);
            return;
        }
        try {
            await work();
            this.fileFailures.delete(path);
        } catch (error) {
            if (!(error instanceof ServerError)) {
                const failures = (this.fileFailures.get(path) ?? 0) + 1;
                this.fileFailures.set(path, failures);
                if (failures < attempts) throw error;
                this.fileFailures.delete(path);
                this.hooks.notice(`Red Sync: ${named(path)} could not be written on this device (${error instanceof Error ? error.message : String(error)}), so it was skipped. To try again, select 'Check everything again' in Red Sync's settings.`);
                return;
            }
            // Other answers from the server, and a lost connection, are tried again after reconnecting.
            if (error.status !== 404 && error.status !== 413) throw error;
            this.hooks.notice(`Red Sync: ${named(path)} cannot be downloaded from the server (${error.message}), so it was skipped. To try again, select 'Check everything again' in Red Sync's settings.`);
        }
    }

    /** Makes the file what the server says; `local` (what is on this device) is unchanged since the last sync. */
    private async takeRemote(path: string, remote: Remote, local: Local | null): Promise<void> {
        if (isFolder(path)) {
            const folder = this.app.vault.getFolderByPath(path.slice(0, -1));
            // A folder deleted elsewhere that still holds files here goes when they do (removeEmptyFolders).
            if (remote.blobId === null && folder?.children.length === 0) {
                await this.trash(folder);
                await this.removeEmptyFolders(path.slice(0, -1));
            }
            if (remote.blobId !== null && !folder) await this.app.vault.createFolder(path.slice(0, -1));
            // Remembered last: a folder that could not be made must not look deleted here at the next comparison.
            await this.remember(path, remote.version, remote.blobId);
            return;
        }
        if (remote.blobId === null) {
            const file = this.app.vault.getFileByPath(path);
            if (file) await this.trash(file);
            await this.remember(path, remote.version, null);
            await this.removeEmptyFolders(path);
            return;
        }
        const data = await this.download(remote.blobId);
        const meta = await this.codec.decodeMeta(remote.meta);
        if (local && isText(path)) {
            // Typing may have continued while downloading: merge rather than overwrite.
            const merged = await this.mergeText(path, toText(local.data), toText(data));
            if (merged === null) return this.keepBoth(path, local, data, meta.mtime, remote);
            await this.remember(path, remote.version, remote.blobId);
            if (merged !== toText(data)) this.waiting.add(path);
            return;
        }
        if (!local && this.caseClash(path)) return;
        await this.writeLocal(path, data, meta.mtime);
        await this.remember(path, remote.version, remote.blobId);
    }

    /**
     * Writing "note.md" where "Note.md" exists would overwrite it on a case-insensitive file system. This device
     * then keeps only the first; the other stays on the server and on devices that can hold both.
     */
    private caseClash(path: string): boolean {
        if (!this.caseInsensitive) return false;
        const lower = path.toLowerCase();
        const clash = this.app.vault.getFiles().find((file) => file.path !== path && file.path.toLowerCase() === lower);
        if (!clash) return false;
        this.hooks.notice(`Red Sync: ${named(path)} and ${named(clash.path)} differ only in capital letters, which this device cannot keep apart. Rename one of them on another device.`);
        return true;
    }

    private async detectCaseInsensitive(): Promise<boolean> {
        const adapter = this.app.vault.adapter;
        // Named after the vault, as one engine per shared folder runs beside the vault's.
        const name = `red-sync-case-probe-${this.account.vaultId.slice(0, 8)}`;
        const probe = `${this.app.vault.configDir}/${name}`;
        try {
            await adapter.write(probe, "");
            return await adapter.exists(`${this.app.vault.configDir}/${name.toUpperCase()}`, false);
        } catch {
            return false;
        } finally {
            await adapter.remove(probe).catch(() => undefined);
        }
    }

    /**
     * Both sides changed the path since `baseBlob`. Edits beat deletions; text merges; otherwise the newer
     * version stays at the path and the other is saved next to it as a conflicted copy.
     */
    private async resolve(path: string, baseBlob: string | null, local: Local | null, remote: Remote): Promise<void> {
        if (remote.blobId === null || !local) {
            if (local) {
                // Deleted elsewhere, edited here: upload the edit on top of the deletion.
                await this.remember(path, remote.version, null);
                this.waiting.add(path);
            } else {
                await this.takeRemote(path, remote, null);
            }
            return;
        }
        const theirs = await this.download(remote.blobId);
        const theirsMeta = await this.codec.decodeMeta(remote.meta);
        const base = isText(path) && baseBlob !== null ? await this.downloadBase(baseBlob) : null;
        if (base !== null) {
            const merged = await this.mergeText(path, toText(base), toText(theirs));
            if (merged !== null) {
                await this.remember(path, remote.version, remote.blobId);
                if (merged !== toText(theirs)) this.waiting.add(path);
                this.hooks.log(`Merged changes to ${named(path)} from another device.`);
                return;
            }
        }
        await this.keepBoth(path, local, theirs, theirsMeta.mtime, remote);
    }

    /** The newer version stays at the path; the older is saved next to it as a conflicted copy. */
    private async keepBoth(path: string, local: Local, theirs: ArrayBuffer, theirsMtime: number, remote: Remote): Promise<void> {
        const mine = (await this.readLocal(path))?.data ?? local.data;
        const mineIsNewer = local.mtime >= theirsMtime;
        const [older, olderMtime] = mineIsNewer ? [theirs, theirsMtime] : [mine, local.mtime];
        const copy = conflictedCopyPath(path, olderMtime, (p) => this.app.vault.getAbstractFileByPath(p) !== null);
        await this.writeLocal(copy, older, olderMtime);
        if (!mineIsNewer) await this.writeLocal(path, theirs, theirsMtime);
        await this.remember(path, remote.version, remote.blobId);
        if (mineIsNewer) this.waiting.add(path);
        this.waiting.add(copy);
        this.hooks.notice(`Red Sync: ${named(path)} was changed on two devices. The other version is saved as ${named(copy)}.`);
    }

    /**
     * Compares every file with the server's listing; after a new device joins or the server lost history. Nothing
     * repeats a comparison by itself, so a file that cannot be written is skipped at once.
     */
    private async reconcile(): Promise<void> {
        const started = Date.now();
        const listing = await this.server.listing();
        const seen = new Set<string>();
        const deletedHere: [string, FileEntry][] = [];
        const paths = await Promise.all(listing.files.map((file) => this.pathOf(file.meta)));
        // Files missing here (all of them on a new device) are downloaded a few ahead, as when catching up.
        const missing = listing.files.filter((file, i) => file.blobId !== null && !isFolder(paths[i]) && !this.skips(paths[i]) && !this.exists(paths[i]));
        let next = 0;
        for (const [i, file] of listing.files.entries()) {
            const path = paths[i];
            if (this.skips(path)) continue;
            if (file === missing[next]) {
                this.prefetch(missing.slice(next, next + PARALLEL_UPLOADS).map((f) => f.blobId));
                next++;
            }
            seen.add(path);
            const entry = this.state.get(path);
            const local = await this.readLocal(path);
            const localId = local ? await this.codec.blobId(local.data) : null;
            if (localId === file.blobId) {
                await this.remember(path, file.version, file.blobId);
            } else if (entry && entry.version > file.version) {
                // The server went back in time (restored from a snapshot): this device has the newer version; upload it.
                await this.remember(path, file.version, file.blobId);
                this.waiting.add(path);
            } else if (!local && entry?.blobId && entry.blobId === file.blobId) {
                deletedHere.push([path, file]);
            } else if (!local || (entry !== undefined && entry.blobId === localId)) {
                await this.unlessUnavailable(path, () => this.takeRemote(path, file, local), 1);
            } else {
                await this.unlessUnavailable(path, () => this.resolve(path, entry?.blobId ?? null, local, file), 1);
            }
        }
        if (this.massDeletion(deletedHere.length)) {
            this.hooks.notice(`Red Sync: ${deletedHere.length} files missing from this vault were brought back from the server rather than deleted everywhere.`);
            for (const [path, file] of deletedHere) await this.unlessUnavailable(path, () => this.takeRemote(path, file, null), 1);
        } else {
            // Deleted here since the last sync: pass the deletions on.
            for (const [path, file] of deletedHere) {
                await this.remember(path, file.version, file.blobId);
                this.waiting.add(path);
            }
        }
        // What the server does not know: upload it as new.
        const here = [...this.app.vault.getFiles().map((file) => file.path), ...this.app.vault.getAllFolders().map((folder) => `${folder.path}/`)];
        for (const path of here) {
            if (seen.has(path) || !this.owns(path)) continue;
            if (this.state.get(path)) await this.state.remove(path);
            this.waiting.add(path);
        }
        for (const path of [...this.state.files.keys()]) {
            if (!seen.has(path) && !this.exists(path)) await this.state.remove(path);
        }
        this.prefetched.clear();
        this.hooks.debug(
            `Compared ${listing.files.length} paths with the server up to change ${listing.headSeq}: ${missing.length} missing here, ${deletedHere.length} deleted here, ${this.waiting.size} to upload (${Date.now() - started} ms).`,
        );
        this.epoch = listing.epoch;
        await this.state.setCursor({ epoch: listing.epoch, seq: listing.headSeq });
        // Reconnect from the listing's position, so changes made meanwhile arrive in order.
        this.socket.restart();
    }

    // The vault and the editor.

    private async pathOf(meta: string): Promise<string> {
        const decoded: Meta = await this.codec.decodeMeta(meta);
        const path = normalizePath(decoded.path.normalize("NFC"));
        return isFolder(decoded.path) ? `${path}/` : path;
    }

    /** Whether Obsidian here accepts the name: Android and Windows refuse characters such as "?" that a Mac allows. */
    private canHold(path: string): boolean {
        try {
            (this.app.vault as unknown as { checkPath?(path: string): void }).checkPath?.(isFolder(path) ? path.slice(0, -1) : path);
            return true;
        } catch {
            return false;
        }
    }

    /** Paths this engine leaves alone: files outside the vault, and those another engine synchronises. */
    private skips(path: string): boolean {
        return isOutside(path) || !this.owns(path);
    }

    private exists(path: string): boolean {
        return isFolder(path) ? this.app.vault.getFolderByPath(path.slice(0, -1)) !== null : this.app.vault.getFileByPath(path) !== null;
    }

    private async trash(file: TAbstractFile): Promise<void> {
        await this.app.fileManager.trashFile(file);
        // The system trash can fail silently (some network or container file systems): use Obsidian's own.
        if (this.app.vault.getAbstractFileByPath(file.path)) await this.app.vault.trash(file, false);
    }

    /** After a deletion from elsewhere: removes the folders around `path` that were deleted elsewhere too and are now empty. */
    private async removeEmptyFolders(path: string): Promise<void> {
        for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
            const folder = this.app.vault.getFolderByPath(path.slice(0, end));
            if (!folder || folder.children.length > 0 || this.state.get(`${folder.path}/`)?.blobId !== null) return;
            await this.trash(folder);
        }
    }

    /** A file's content, from a download started ahead when there is one. */
    private download(blobId: string): Promise<ArrayBuffer> {
        const ahead = this.prefetched.get(blobId);
        this.prefetched.delete(blobId);
        return ahead ?? this.fetchBlob(blobId);
    }

    /** The version both sides started from; null when the server no longer has it, and both versions are then kept. */
    private async downloadBase(blobId: string): Promise<ArrayBuffer | null> {
        try {
            return await this.download(blobId);
        } catch (error) {
            if (error instanceof ServerError && error.status === 404) return null;
            throw error;
        }
    }

    /** Starts downloading the files applied next, so a few download while one is written. */
    private prefetch(blobIds: (string | null)[]): void {
        for (const blobId of blobIds) {
            if (!blobId || this.prefetched.has(blobId)) continue;
            const pending = this.fetchBlob(blobId);
            pending.catch(() => undefined);
            this.prefetched.set(blobId, pending);
        }
    }

    private async fetchBlob(blobId: string): Promise<ArrayBuffer> {
        return this.codec.decodeBlob(await this.server.getBlob(blobId));
    }

    /**
     * Applies the changes from `base` to `theirs` onto the text as it is right now (the open editor, or the file
     * on disk), with no await between reading and writing so no keystroke is lost. Null when they cannot be combined.
     */
    private async mergeText(path: string, base: string, theirs: string): Promise<string | null> {
        let view = this.editorFor(path);
        if (view) {
            // Merging into a word being typed can split it; wait for a pause (but not forever).
            const start = Date.now();
            while (Date.now() - (this.lastTyped.get(path) ?? 0) < IDLE_MS && Date.now() - start < 5000) await sleep(100);
            view = this.editorFor(path);
        }
        if (view) {
            const merged = mergeFile(path, base, view.editor.getValue(), theirs, parseYaml);
            if (merged !== null) {
                applyToEditor(view.editor, merged);
                await view.save();
            }
            return merged;
        }
        const file = this.app.vault.getFileByPath(path);
        if (!file) {
            await this.writeLocal(path, toData(theirs));
            return theirs;
        }
        let merged = null as string | null;
        await this.app.vault.process(file, (current) => (merged = mergeFile(path, base, current, theirs, parseYaml)) ?? current);
        return merged;
    }

    /** Many files gone at once is more likely a vault folder not (yet) all there than a choice: a device's deletions reach every device. */
    private massDeletion(count: number): boolean {
        let known = 0;
        for (const entry of this.state.files.values()) if (entry.blobId !== null) known++;
        return count > MASS_DELETION_FILES && count > known * MASS_DELETION_SHARE;
    }

    private async remember(path: string, version: number, blobId: string | null): Promise<void> {
        const stat = this.app.vault.getFileByPath(path)?.stat;
        await this.state.set(path, { version, blobId, mtime: stat?.mtime ?? 0, size: stat?.size ?? 0 });
    }

    /**
     * The open note being edited at `path`. Not one in reading view: Obsidian does not save its hidden editor, so a
     * change made there would never reach the file.
     */
    private editorFor(path: string): MarkdownView | null {
        if (!isText(path)) return null;
        for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
            if (leaf.view instanceof MarkdownView && leaf.view.file?.path === path && leaf.view.getMode() === "source") return leaf.view;
        }
        return null;
    }

    /** The file as the user sees it: the editor's text when it is open, which may not be saved yet. */
    private async readLocal(path: string): Promise<Local | null> {
        if (isFolder(path)) return this.exists(path) ? { data: new ArrayBuffer(0), mtime: 0, size: 0 } : null;
        const file = this.app.vault.getFileByPath(path);
        if (!file) return null;
        const view = this.editorFor(path);
        const data = view ? toData(view.editor.getValue()) : await this.app.vault.readBinary(file);
        return { data, mtime: file.stat.mtime, size: file.stat.size };
    }

    /**
     * Writes a file; a note being edited is changed in its editor instead, so the cursor and undo history stay, and
     * saved at once: the file must hold what is remembered as synchronised, even if the app is closed right after.
     */
    private async writeLocal(path: string, data: ArrayBuffer, mtime?: number): Promise<void> {
        const view = this.editorFor(path);
        if (view) {
            applyToEditor(view.editor, toText(data));
            await view.save();
            return;
        }
        const options = mtime ? { mtime } : undefined;
        const file = this.app.vault.getFileByPath(path);
        if (file) {
            await this.app.vault.modifyBinary(file, data, options);
            return;
        }
        const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
        if (folder && !this.app.vault.getFolderByPath(folder)) await this.app.vault.createFolder(folder);
        await this.app.vault.createBinary(path, data, options);
    }
}

/** Turns the editor's text into `next` with the smallest edits, so the cursor moves with the text around it. */
export function applyToEditor(editor: Editor, next: string): void {
    const current = editor.getValue();
    if (current === next) return;
    const dmp = new DiffMatchPatch();
    const diffs = dmp.diff_main(current, next);
    dmp.diff_cleanupEfficiency(diffs);
    const changes: EditorChange[] = [];
    let offset = 0;
    for (const [operation, text] of diffs) {
        if (operation === DiffMatchPatch.DIFF_EQUAL) {
            offset += text.length;
        } else if (operation === DiffMatchPatch.DIFF_DELETE) {
            changes.push({ from: editor.offsetToPos(offset), to: editor.offsetToPos(offset + text.length), text: "" });
            offset += text.length;
        } else {
            changes.push({ from: editor.offsetToPos(offset), text });
        }
    }
    editor.transaction({ changes });
}

/** Maps `items` through `work`, at most `limit` at a time, keeping their order. */
async function inParallel<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await work(items[i]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

const stamp = (file: { mtime: number; size: number }) => `${file.mtime}:${file.size}`;

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

const short = (id: string | null | undefined) => (id === undefined ? "none" : id === null ? "deleted" : id.slice(0, 8));
