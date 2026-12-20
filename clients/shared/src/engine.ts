import DiffMatchPatch from "diff-match-patch";
import {
  MarkdownView,
  normalizePath,
  parseYaml,
  TFile,
  TFolder,
} from "obsidian";
import type { App, Editor, EditorChange, TAbstractFile } from "obsidian";

import type { Codec, Meta } from "./codec";
import { Server, ServerError, Socket } from "./connection";
import type { Account } from "./connection";
import { named } from "./log";
import { conflictedCopyPath, isText, mergeFile, toData, toText } from "./merge";
import type { Change } from "./protocol/Change";
import type { CommitOp } from "./protocol/CommitOp";
import type { CommitResult } from "./protocol/CommitResult";
import type { FileEntry } from "./protocol/FileEntry";
import type { ServerMessage } from "./protocol/ServerMessage";
import type { SyncState } from "./state";

const IDLE_MS = 1000;
const MAX_DELAY_MS = 3000;
const MASS_DELETION_FILES = 20;
const MASS_DELETION_SHARE = 0.25;
const BATCH = 50;
const PARALLEL_UPLOADS = 6;
const FAILURES_ALLOWED = 3;
const isFolder = (path: string) => path.endsWith("/");
const isOutside = (path: string) => path.startsWith("file:");

type Changes = Extract<ServerMessage, { type: "changes" }>;

export type Status =
  | { state: "synced" | "syncing" | "offline"; pending: number }
  | { state: "failing"; reason: string; pending: number }
  | { state: "stopped"; reason: string };

interface Local {
  data: ArrayBuffer;
  mtime: number;
  size: number;
}

interface Prepared {
  path: string;
  baseBlob: string | null;
  local: Local | null;
  blobId: string | null;
  op: CommitOp;
}

interface Remote {
  version: number;
  blobId: string | null;
  meta: string;
}

export interface EngineHooks {
  log: (message: string) => void;
  /** Every change and upload; recorded only with 'Detailed log' on. */
  debug: (message: string) => void;
  notice: (message: string) => void;
  status: (status: Status) => void;
  /** The server refused this device: revoked, or its owner removed. */
  revoked: () => void;
  /** The vault's shared folders changed on the server. */
  sharesChanged?: () => void;
}

/** Turns the editor's text into `next` with the smallest edits, so the cursor moves with the text around it. */
export const applyToEditor = (editor: Editor, next: string) => {
  const current = editor.getValue();

  if (current === next) {
    return;
  }

  const dmp = new DiffMatchPatch();
  const diffs = dmp.diff_main(current, next);
  dmp.diff_cleanupEfficiency(diffs);
  const changes: EditorChange[] = [];
  let offset = 0;

  for (const [operation, text] of diffs) {
    if (operation === DiffMatchPatch.DIFF_EQUAL) {
      offset += text.length;
    } else if (operation === DiffMatchPatch.DIFF_DELETE) {
      changes.push({
        from: editor.offsetToPos(offset),
        to: editor.offsetToPos(offset + text.length),
        text: "",
      });
      offset += text.length;
    } else {
      changes.push({ from: editor.offsetToPos(offset), text });
    }
  }

  editor.transaction({ changes });
};

const inParallel = async <T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>
) => {
  const results: R[] = [];
  let next = 0;

  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      // oxlint-disable-next-line no-await-in-loop -- a worker takes its next item only when the last is done; that is the limit.
      results[i] = await work(items[i]);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );

  return results;
};

const stamp = (file: { mtime: number; size: number }) =>
  `${file.mtime}:${file.size}`;

const sleep = (ms: number) =>
  // oxlint-disable-next-line promise/avoid-new -- setTimeout takes a callback; this adapts it to a promise.
  new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });

const short = (id: string | null | undefined) => {
  if (id === undefined) {
    return "none";
  }

  return id === null ? "deleted" : id.slice(0, 8);
};

export class SyncEngine {
  private readonly server: Server;
  private readonly socket: Socket;
  private queue: Promise<void> = Promise.resolve();
  private running = 0;
  private debounced = new Map<string, { first: number; timer: number }>();
  private waiting = new Set<string>();
  private epoch: string | null;
  private caseInsensitive = false;
  private flushTimer?: number;
  private lastTyped = new Map<string, number>();
  private incoming: Changes[] = [];
  private tooLarge = new Map<string, string>();
  private storageFullSaid = false;
  private deprecatedSaid = false;
  private failedSteps = 0;
  private failure = "";
  private fileFailures = new Map<string, number>();
  private unsupported = false;
  private reported?: Status["state"];
  private stopped = false;
  private prefetched = new Map<string, Promise<ArrayBuffer>>();
  private readonly app: App;
  readonly account: Account;
  private readonly state: SyncState;
  private readonly codec: Codec;
  private readonly hooks: EngineHooks;
  private readonly owns: (path: string) => boolean;

  constructor(
    app: App,
    account: Account,
    state: SyncState,
    codec: Codec,
    hooks: EngineHooks,
    owns: (path: string) => boolean = () => true
  ) {
    this.app = app;
    this.account = account;
    this.state = state;
    this.codec = codec;
    this.hooks = hooks;
    this.owns = owns;
    this.server = new Server(account);
    this.epoch = state.cursor.epoch;
    this.socket = new Socket(account, () => this.state.cursor, {
      message: (message) => {
        switch (message.type) {
          case "welcome": {
            this.hooks.debug(
              `Connected: the server is at change ${message.headSeq}, this device at ${this.state.cursor.seq}.`
            );
            // WARNING: the server resends everything after the cursor; what an earlier connection left would be applied twice.
            this.incoming.length = 0;

            if (message.deprecated && !this.deprecatedSaid) {
              this.deprecatedSaid = true;
              this.hooks.notice(
                "Red Sync: your server will soon stop working with this version of Red Sync. Update Red Sync on this device."
              );
            }

            if (this.state.cursor.epoch === null) {
              this.enqueue(() => this.reconcile());
            } else {
              this.epoch = message.epoch;
              this.flush();
            }

            break;
          }

          case "changes": {
            if (this.incoming.length === 0) {
              this.enqueue(() => this.applyChanges(this.incoming.splice(0)));
            }

            this.incoming.push(message);
            break;
          }

          case "reset": {
            this.hooks.log(
              "The server's history changed; comparing every file with it."
            );
            this.enqueue(() => this.reconcile());
            break;
          }

          case "sharesChanged": {
            this.hooks.sharesChanged?.();
            break;
          }

          default: {
            break;
          }
        }

        this.report();
      },
      closed: (code) => {
        if (code === 4001 || code === 4003) {
          this.hooks.revoked();
        } else if (code === 4000) {
          this.unsupported = true;
          this.hooks.notice(
            "Red Sync: this device and the server run different versions of Red Sync. Update both to the latest release."
          );
          this.report();
        } else {
          this.report();
        }
      },
      debug: (message) => this.hooks.debug(message),
    });
  }

  start() {
    this.enqueue(async () => {
      this.caseInsensitive = await this.detectCaseInsensitive();
      this.scan();
    });
    this.socket.start();
    this.report();
  }

  stop() {
    this.stopped = true;
    this.socket.stop();

    for (const { timer } of this.debounced.values()) {
      window.clearTimeout(timer);
    }

    this.debounced.clear();
    this.state.close();
  }

  /** Compares every file with the server, from the settings page. */
  checkAll() {
    this.enqueue(() => this.reconcile());
  }

  /** When the network returns or the app comes to the foreground: check the connection now. */
  wake() {
    this.socket.wake();
  }

  /** This path's earlier versions on the server, newest first. */
  async versions(path: string) {
    return this.server.versions(await this.codec.pathId(path));
  }

  /** One version's content, decrypted. */
  async versionData(blobId: string) {
    return this.codec.decodeBlob(await this.server.getBlob(blobId));
  }

  /** Puts an earlier version back; like any edit, it is uploaded as the newest version. */
  async restore(path: string, data: ArrayBuffer) {
    await this.writeLocal(path, data);
  }

  onLocalChange(file: TAbstractFile, oldPath?: string) {
    if (file instanceof TFile) {
      if (oldPath) {
        this.touch(oldPath);
      }

      this.touch(file.path);
    } else if (file instanceof TFolder) {
      for (const folder of [oldPath ?? file.path, file.path]) {
        for (const path of this.state.files.keys()) {
          if (path.startsWith(`${folder}/`)) {
            this.touch(path);
          }
        }
      }

      for (const child of this.app.vault.getFiles()) {
        if (child.path.startsWith(`${file.path}/`)) {
          this.touch(child.path);
        }
      }

      for (const child of this.app.vault.getAllFolders()) {
        if (`${child.path}/`.startsWith(`${file.path}/`)) {
          this.touch(`${child.path}/`);
        }
      }
    }
  }

  onEditorChange(path: string) {
    this.lastTyped.set(path, Date.now());
    this.touch(path);
  }

  private touch(path: string) {
    if (!this.owns(path)) {
      return;
    }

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
      Math.max(0, Math.min(IDLE_MS, first + MAX_DELAY_MS - now))
    );

    this.debounced.set(path, { first, timer });
    this.report();
  }

  private scheduleFlush() {
    if (this.flushTimer !== undefined) {
      return;
    }

    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, 50);
  }

  private flush() {
    if (!this.socket.connected || this.state.cursor.epoch === null) {
      return;
    }

    const paths = [...this.waiting];
    this.waiting.clear();

    for (let i = 0; i < paths.length; i += BATCH) {
      const batch = paths.slice(i, i + BATCH);
      this.enqueue(async () => {
        try {
          await this.uploadBatch(batch);
        } catch (error) {
          for (const path of batch) {
            this.waiting.add(path);
          }

          throw error;
        }
      });
    }
  }

  private enqueue(task: () => Promise<void>) {
    this.running += 1;
    this.report();
    const previous = this.queue;
    this.queue = (async () => {
      await previous;

      try {
        await task();
        this.failedSteps = 0;
      } catch (error) {
        if (this.stopped) {
          return;
        }

        this.hooks.log(`Synchronisation step failed: ${String(error)}`);

        if (error instanceof Error && error.stack) {
          this.hooks.debug(error.stack);
        }

        const connectionLost =
          error instanceof ServerError && error.status === 0;

        if (!connectionLost) {
          this.failure = error instanceof Error ? error.message : String(error);

          const serverFullHasItsOwnNotice =
            error instanceof ServerError && error.code === "quotaExceeded";

          this.failedSteps += 1;

          if (
            this.failedSteps === FAILURES_ALLOWED &&
            !serverFullHasItsOwnNotice
          ) {
            this.hooks.notice(
              `Red Sync: synchronisation keeps failing (${this.failure}). The log in Red Sync's settings has the details.`
            );
          }
        }
      } finally {
        this.running -= 1;
        this.report();
      }
    })();
  }

  private report() {
    if (this.stopped) {
      return;
    }

    const pending = this.running + this.waiting.size + this.debounced.size;
    const connectedState = pending > 0 ? "syncing" : "synced";

    let status: Status = {
      state: this.socket.connected ? connectedState : "offline",
      pending,
    };

    if (this.unsupported) {
      status = {
        state: "stopped",
        reason: "Update Red Sync on this device and the server.",
      };
    } else if (this.failedSteps >= FAILURES_ALLOWED) {
      status = { state: "failing", reason: this.failure, pending };
    }

    const stateWorthRecording =
      status.state === "syncing" ? "synced" : status.state;

    if (stateWorthRecording !== this.reported) {
      this.hooks.debug(`Status: ${status.state}.`);
    }

    this.reported = stateWorthRecording;
    this.hooks.status(status);
  }

  /** Every path this device has synchronised, deleted ones included. */
  paths() {
    return this.state.files.keys();
  }

  private scan() {
    for (const file of this.app.vault.getFiles()) {
      if (!this.owns(file.path)) {
        continue;
      }

      const entry = this.state.get(file.path);

      if (
        !entry ||
        entry.blobId === null ||
        entry.mtime !== file.stat.mtime ||
        entry.size !== file.stat.size
      ) {
        this.waiting.add(file.path);
      }
    }

    for (const folder of this.app.vault.getAllFolders()) {
      if (
        this.owns(`${folder.path}/`) &&
        !this.state.get(`${folder.path}/`)?.blobId
      ) {
        this.waiting.add(`${folder.path}/`);
      }
    }

    const missing = [...this.state.files].filter(
      ([path, entry]) => entry.blobId !== null && !this.exists(path)
    );

    this.hooks.debug(
      `Start-up scan: ${this.waiting.size} changed while Obsidian was closed, ${missing.length} missing.`
    );

    if (this.massDeletion(missing.length)) {
      this.hooks.notice(
        `Red Sync: ${missing.length} synchronised files are missing from this vault, so they were not deleted on your other devices. To bring them back, select 'Check everything again' in Red Sync's settings.`
      );
    } else {
      for (const [path] of missing) {
        this.waiting.add(path);
      }
    }

    this.flush();
  }

  private async uploadBatch(paths: string[]) {
    const started = Date.now();

    const preparedOrUnchanged = await inParallel(
      paths,
      PARALLEL_UPLOADS,
      (path) => this.prepare(path)
    );

    const prepared = preparedOrUnchanged.filter(
      (p): p is Prepared => p !== null
    );

    if (prepared.length === 0) {
      return;
    }

    const results = await this.socket.commit(prepared.map((p) => p.op));

    const missing = prepared.filter(
      (_, i) => results[i].status === "missingBlob"
    );

    const refused = new Map<Prepared, Local>();
    await inParallel(missing, PARALLEL_UPLOADS, async (p) => {
      const { blobId, local } = p;

      if (blobId === null || local === null) {
        throw new Error(
          `The server asked for the content of ${named(p.path)}, which is deleted.`
        );
      }

      try {
        await this.server.putBlob(
          blobId,
          await this.codec.encodeBlob(local.data)
        );
      } catch (error) {
        if (error instanceof ServerError && error.code === "tooLarge") {
          refused.set(p, local);

          return;
        }

        if (
          error instanceof ServerError &&
          error.code === "quotaExceeded" &&
          !this.storageFullSaid
        ) {
          this.storageFullSaid = true;
          this.hooks.notice(
            "Red Sync: storage on the server is full, so changes on this device are not uploaded. Ask the server's owner for more."
          );
        }

        throw error;
      }
    });
    const uploaded = missing.filter((p) => !refused.has(p));

    if (uploaded.length > 0) {
      const retried = await this.socket.commit(uploaded.map((p) => p.op));

      for (const [i, p] of uploaded.entries()) {
        results[prepared.indexOf(p)] = retried[i];
      }
    }

    for (const [p, local] of refused) {
      this.tooLarge.set(p.path, stamp(local));
      this.hooks.notice(
        `Red Sync: ${named(p.path)} is larger than the server accepts, so it stays on this device only.`
      );
    }

    for (const [i, p] of prepared.entries()) {
      if (!refused.has(p)) {
        // oxlint-disable-next-line no-await-in-loop -- results are applied one at a time, in commit order, as each writes the sync state.
        await this.handleResult(
          p.path,
          p.baseBlob,
          p.local,
          p.blobId,
          results[i]
        );
      }
    }

    this.hooks.debug(
      `Uploaded ${prepared.length} of ${paths.length} paths, ${uploaded.length} with new content, ${refused.size} refused (${Date.now() - started} ms).`
    );
  }

  private async prepare(path: string) {
    if (this.skips(path)) {
      return null;
    }

    const stat = this.app.vault.getFileByPath(path)?.stat;

    if (stat && this.tooLarge.get(path) === stamp(stat)) {
      return null;
    }

    const entry = this.state.get(path);
    const local = await this.readLocal(path);
    let blobId: string | null = null;

    if (local) {
      blobId = await this.codec.blobId(local.data);

      if (entry?.blobId === blobId) {
        if (entry.mtime !== local.mtime || entry.size !== local.size) {
          await this.remember(path, entry.version, blobId);
        }

        return null;
      }
    } else if (!entry || entry.blobId === null) {
      return null;
    }

    const meta = await this.codec.encodeMeta({
      path,
      mtime: local?.mtime ?? Date.now(),
      size: local?.data.byteLength ?? 0,
    });

    const op = {
      pathId: await this.codec.pathId(path),
      baseVersion: entry?.version ?? 0,
      blobId,
      meta,
    };

    const prepared: Prepared = {
      path,
      baseBlob: entry?.blobId ?? null,
      local,
      blobId,
      op,
    };

    return prepared;
  }

  private async handleResult(
    path: string,
    baseBlob: string | null,
    local: Local | null,
    blobId: string | null,
    result: CommitResult
  ) {
    this.hooks.debug(
      `Commit ${named(path)} (${short(blobId)} on ${short(baseBlob)}): ${result.status}${"version" in result ? ` version ${result.version}` : ""}.`
    );

    switch (result.status) {
      case "ok": {
        await this.remember(path, result.version, blobId);
        break;
      }

      case "missingBlob": {
        this.waiting.add(path);
        break;
      }

      case "conflict": {
        await this.resolve(path, baseBlob, local, result);
        break;
      }

      default: {
        break;
      }
    }
  }

  private async applyChanges(messages: Changes[]) {
    const changes = messages.flatMap((message) => message.items);

    const lastSeqOfPath = new Map(
      changes.map((change) => [change.pathId, change.seq])
    );

    const todo = changes.filter(
      (change) =>
        change.seq > this.state.cursor.seq &&
        change.deviceId !== this.account.deviceId &&
        lastSeqOfPath.get(change.pathId) === change.seq
    );

    let next = 0;
    let applied = this.state.cursor.seq;
    const started = Date.now();

    try {
      for (const message of messages) {
        if (message.upTo <= applied) {
          continue;
        }

        const changesAreMissing = message.after > applied;

        if (changesAreMissing) {
          this.hooks.debug(
            `Changes after ${applied} are missing (these follow ${message.after}): reconnecting.`
          );
          this.socket.restart();

          return;
        }

        for (const change of message.items) {
          if (change === todo[next]) {
            this.prefetch(
              todo.slice(next, next + PARALLEL_UPLOADS).map((c) => c.blobId)
            );
            next += 1;
            // oxlint-disable-next-line no-await-in-loop -- changes are applied one at a time, in the order the server made them.
            await this.applyChange(change);

            if (change.blobId) {
              this.prefetched.delete(change.blobId);
            }
          }

          applied = Math.max(applied, change.seq);
        }

        applied = message.upTo;
      }

      if (todo.length > 0) {
        this.hooks.debug(
          `Applied ${todo.length} of ${changes.length} changes, up to ${applied} (${Date.now() - started} ms).`
        );
      }
    } catch (error) {
      this.hooks.debug(`Applying changes failed at ${applied}.`);
      this.socket.retry();
      throw error;
    } finally {
      this.prefetched.clear();

      if (applied > this.state.cursor.seq) {
        await this.state.setCursor({ epoch: this.epoch, seq: applied });
        this.socket.reportApplied();
      }
    }
  }

  private async applyChange(change: Change) {
    const path = await this.pathOf(change.meta);

    const deletionOfUnholdableName =
      change.blobId === null && !this.canHold(path);

    if (this.skips(path) || deletionOfUnholdableName) {
      return;
    }

    const entry = this.state.get(path);

    // WARNING: already past this version (learnt from a conflict answer or the listing), replaying it would undo newer changes.
    if (entry && change.version <= entry.version) {
      return;
    }

    const local = await this.readLocal(path);
    const localId = local ? await this.codec.blobId(local.data) : null;
    this.hooks.debug(
      `Change ${change.seq}: ${named(path)} version ${change.version} (${short(change.blobId)}); here version ${entry?.version} (${short(entry?.blobId)}), file ${short(localId)}.`
    );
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

  private async unlessUnavailable(
    path: string,
    work: () => Promise<void>,
    attempts = FAILURES_ALLOWED
  ) {
    if (!this.canHold(path)) {
      this.hooks.notice(
        `Red Sync: ${named(path)} has a name this device cannot use, so it was skipped. Rename it on the device it came from.`
      );

      return;
    }

    try {
      await work();
      this.fileFailures.delete(path);
    } catch (error) {
      if (!(error instanceof ServerError)) {
        const failures = (this.fileFailures.get(path) ?? 0) + 1;
        this.fileFailures.set(path, failures);

        if (failures < attempts) {
          throw error;
        }

        this.fileFailures.delete(path);
        this.hooks.notice(
          `Red Sync: ${named(path)} could not be written on this device (${error instanceof Error ? error.message : String(error)}), so it was skipped. To try again, select 'Check everything again' in Red Sync's settings.`
        );

        return;
      }

      const serverCannotSend = error.status === 404 || error.status === 413;

      if (!serverCannotSend) {
        throw error;
      }

      this.hooks.notice(
        `Red Sync: ${named(path)} cannot be downloaded from the server (${error.message}), so it was skipped. To try again, select 'Check everything again' in Red Sync's settings.`
      );
    }
  }

  private async takeRemote(path: string, remote: Remote, local: Local | null) {
    if (isFolder(path)) {
      const folder = this.app.vault.getFolderByPath(path.slice(0, -1));

      if (remote.blobId === null && folder?.children.length === 0) {
        await this.trash(folder);
        await this.removeEmptyFolders(path.slice(0, -1));
      }

      if (remote.blobId !== null && !folder) {
        await this.app.vault.createFolder(path.slice(0, -1));
      }

      // WARNING: remembered last, so a folder that could not be made does not look deleted here at the next comparison.
      await this.remember(path, remote.version, remote.blobId);

      return;
    }

    if (remote.blobId === null) {
      const file = this.app.vault.getFileByPath(path);

      if (file) {
        await this.trash(file);
      }

      await this.remember(path, remote.version, null);
      await this.removeEmptyFolders(path);

      return;
    }

    const data = await this.download(remote.blobId);
    const meta = await this.codec.decodeMeta(remote.meta);

    if (local && isText(path)) {
      // WARNING: typing may have continued while downloading; merge rather than overwrite.
      const merged = await this.mergeText(
        path,
        toText(local.data),
        toText(data)
      );

      if (merged === null) {
        return this.keepBoth(path, local, data, meta.mtime, remote);
      }

      await this.remember(path, remote.version, remote.blobId);

      if (merged !== toText(data)) {
        this.waiting.add(path);
      }

      return;
    }

    if (!local && this.caseClash(path)) {
      return;
    }

    await this.writeLocal(path, data, meta.mtime);
    await this.remember(path, remote.version, remote.blobId);
  }

  private caseClash(path: string) {
    if (!this.caseInsensitive) {
      return false;
    }

    const lower = path.toLowerCase();

    const clash = this.app.vault
      .getFiles()
      .find((file) => file.path !== path && file.path.toLowerCase() === lower);

    if (!clash) {
      return false;
    }

    this.hooks.notice(
      `Red Sync: ${named(path)} and ${named(clash.path)} differ only in capital letters, which this device cannot keep apart. Rename one of them on another device.`
    );

    return true;
  }

  private async detectCaseInsensitive() {
    const { adapter } = this.app.vault;
    const name = `red-sync-case-probe-${this.account.vaultId.slice(0, 8)}`;
    const probe = `${this.app.vault.configDir}/${name}`;

    try {
      await adapter.write(probe, "");

      return await adapter.exists(
        `${this.app.vault.configDir}/${name.toUpperCase()}`,
        false
      );
    } catch {
      return false;
    } finally {
      await adapter.remove(probe).catch(() => null);
    }
  }

  private async resolve(
    path: string,
    baseBlob: string | null,
    local: Local | null,
    remote: Remote
  ) {
    if (remote.blobId === null || !local) {
      if (local) {
        await this.remember(path, remote.version, null);
        this.waiting.add(path);
      } else {
        await this.takeRemote(path, remote, null);
      }

      return;
    }

    const theirs = await this.download(remote.blobId);
    const theirsMeta = await this.codec.decodeMeta(remote.meta);

    const base =
      isText(path) && baseBlob !== null
        ? await this.downloadBase(baseBlob)
        : null;

    if (base !== null) {
      const merged = await this.mergeText(path, toText(base), toText(theirs));

      if (merged !== null) {
        await this.remember(path, remote.version, remote.blobId);

        if (merged !== toText(theirs)) {
          this.waiting.add(path);
        }

        this.hooks.log(`Merged changes to ${named(path)} from another device.`);

        return;
      }
    }

    await this.keepBoth(path, local, theirs, theirsMeta.mtime, remote);
  }

  private async keepBoth(
    path: string,
    local: Local,
    theirs: ArrayBuffer,
    theirsMtime: number,
    remote: Remote
  ) {
    const current = await this.readLocal(path);
    const mine = current?.data ?? local.data;
    const mineIsNewer = local.mtime >= theirsMtime;

    const [older, olderMtime] = mineIsNewer
      ? [theirs, theirsMtime]
      : [mine, local.mtime];

    const copy = conflictedCopyPath(
      path,
      olderMtime,
      (p) => this.app.vault.getAbstractFileByPath(p) !== null
    );

    await this.writeLocal(copy, older, olderMtime);

    if (!mineIsNewer) {
      await this.writeLocal(path, theirs, theirsMtime);
    }

    await this.remember(path, remote.version, remote.blobId);

    if (mineIsNewer) {
      this.waiting.add(path);
    }

    this.waiting.add(copy);
    this.hooks.notice(
      `Red Sync: ${named(path)} was changed on two devices. The other version is saved as ${named(copy)}.`
    );
  }

  private async reconcile() {
    const started = Date.now();
    const listing = await this.server.listing();
    const seen = new Set<string>();
    const deletedHere: [string, FileEntry][] = [];

    const paths = await Promise.all(
      listing.files.map((file) => this.pathOf(file.meta))
    );

    const missing = listing.files.filter(
      (file, i) =>
        file.blobId !== null &&
        !isFolder(paths[i]) &&
        !this.skips(paths[i]) &&
        !this.exists(paths[i])
    );

    let next = 0;

    for (const [i, file] of listing.files.entries()) {
      const path = paths[i];

      if (this.skips(path)) {
        continue;
      }

      if (file === missing[next]) {
        this.prefetch(
          missing.slice(next, next + PARALLEL_UPLOADS).map((f) => f.blobId)
        );
        next += 1;
      }

      seen.add(path);
      // oxlint-disable-next-line no-await-in-loop -- files are compared and written one at a time, in listing order.
      await this.reconcileFile(path, file, deletedHere);
    }

    await this.settleDeletedHere(deletedHere);
    await this.forgetUnlisted(seen);

    this.prefetched.clear();
    this.hooks.debug(
      `Compared ${listing.files.length} paths with the server up to change ${listing.headSeq}: ${missing.length} missing here, ${deletedHere.length} deleted here, ${this.waiting.size} to upload (${Date.now() - started} ms).`
    );
    this.epoch = listing.epoch;
    await this.state.setCursor({ epoch: listing.epoch, seq: listing.headSeq });
    this.socket.restart();
  }

  private async reconcileFile(
    path: string,
    file: FileEntry,
    deletedHere: [string, FileEntry][]
  ) {
    const entry = this.state.get(path);
    const local = await this.readLocal(path);
    const localId = local ? await this.codec.blobId(local.data) : null;

    const serverWentBackInTime =
      entry !== undefined && entry.version > file.version;

    if (localId === file.blobId) {
      await this.remember(path, file.version, file.blobId);
    } else if (serverWentBackInTime) {
      await this.remember(path, file.version, file.blobId);
      this.waiting.add(path);
    } else if (!local && entry?.blobId && entry.blobId === file.blobId) {
      deletedHere.push([path, file]);
    } else if (!local || (entry !== undefined && entry.blobId === localId)) {
      await this.unlessUnavailable(
        path,
        () => this.takeRemote(path, file, local),
        1
      );
    } else {
      await this.unlessUnavailable(
        path,
        () => this.resolve(path, entry?.blobId ?? null, local, file),
        1
      );
    }
  }

  private async settleDeletedHere(deletedHere: [string, FileEntry][]) {
    if (this.massDeletion(deletedHere.length)) {
      this.hooks.notice(
        `Red Sync: ${deletedHere.length} files missing from this vault were brought back from the server rather than deleted everywhere.`
      );

      for (const [path, file] of deletedHere) {
        // oxlint-disable-next-line no-await-in-loop -- files are written one at a time, as everywhere else in the engine.
        await this.unlessUnavailable(
          path,
          () => this.takeRemote(path, file, null),
          1
        );
      }

      return;
    }

    for (const [path, file] of deletedHere) {
      // oxlint-disable-next-line no-await-in-loop -- the sync state is written one path at a time.
      await this.remember(path, file.version, file.blobId);
      this.waiting.add(path);
    }
  }

  private async forgetUnlisted(seen: Set<string>) {
    const here = [
      ...this.app.vault.getFiles().map((file) => file.path),
      ...this.app.vault.getAllFolders().map((folder) => `${folder.path}/`),
    ];

    for (const path of here) {
      if (seen.has(path) || !this.owns(path)) {
        continue;
      }

      if (this.state.get(path)) {
        // oxlint-disable-next-line no-await-in-loop -- the sync state is written one path at a time.
        await this.state.remove(path);
      }

      this.waiting.add(path);
    }

    // oxlint-disable-next-line unicorn/no-useless-spread -- a copy of the keys, as the loop removes entries from the map it walks.
    for (const path of [...this.state.files.keys()]) {
      if (!seen.has(path) && !this.exists(path)) {
        // oxlint-disable-next-line no-await-in-loop -- the sync state is written one path at a time.
        await this.state.remove(path);
      }
    }
  }

  private async pathOf(meta: string) {
    const decoded: Meta = await this.codec.decodeMeta(meta);
    const path = normalizePath(decoded.path.normalize("NFC"));

    return isFolder(decoded.path) ? `${path}/` : path;
  }

  private canHold(path: string) {
    // SAFETY: checkPath is Obsidian's own, undocumented name check; declared optional, as it may be absent.
    const vault = this.app.vault as typeof this.app.vault & {
      checkPath?: (path: string) => void;
    };

    try {
      vault.checkPath?.(isFolder(path) ? path.slice(0, -1) : path);

      return true;
    } catch {
      return false;
    }
  }

  private skips(path: string) {
    return isOutside(path) || !this.owns(path);
  }

  private exists(path: string) {
    return isFolder(path)
      ? this.app.vault.getFolderByPath(path.slice(0, -1)) !== null
      : this.app.vault.getFileByPath(path) !== null;
  }

  private async trash(file: TAbstractFile) {
    await this.app.fileManager.trashFile(file);

    const systemTrashFailedSilently =
      this.app.vault.getAbstractFileByPath(file.path) !== null;

    if (systemTrashFailedSilently) {
      await this.app.vault.trash(file, false);
    }
  }

  private async removeEmptyFolders(path: string) {
    for (
      let end = path.lastIndexOf("/");
      end > 0;
      end = path.lastIndexOf("/", end - 1)
    ) {
      const folder = this.app.vault.getFolderByPath(path.slice(0, end));

      if (
        !folder ||
        folder.children.length > 0 ||
        this.state.get(`${folder.path}/`)?.blobId !== null
      ) {
        return;
      }

      // oxlint-disable-next-line no-await-in-loop -- each folder is empty only once the one inside it is gone.
      await this.trash(folder);
    }
  }

  private download(blobId: string) {
    const ahead = this.prefetched.get(blobId);
    this.prefetched.delete(blobId);

    return ahead ?? this.fetchBlob(blobId);
  }

  private async downloadBase(blobId: string) {
    try {
      return await this.download(blobId);
    } catch (error) {
      if (error instanceof ServerError && error.status === 404) {
        return null;
      }

      throw error;
    }
  }

  private prefetch(blobIds: (string | null)[]) {
    for (const blobId of blobIds) {
      if (!blobId || this.prefetched.has(blobId)) {
        continue;
      }

      const pending = this.fetchBlob(blobId);
      pending.catch(() => null);
      this.prefetched.set(blobId, pending);
    }
  }

  private async fetchBlob(blobId: string) {
    return this.codec.decodeBlob(await this.server.getBlob(blobId));
  }

  // WARNING: no await between reading the text (editor or file) and writing the merge, or keystrokes are lost.
  private async mergeText(path: string, base: string, theirs: string) {
    let view = this.editorFor(path);

    if (view) {
      const start = Date.now();

      const typingNow = () =>
        Date.now() - (this.lastTyped.get(path) ?? 0) < IDLE_MS;

      while (typingNow() && Date.now() - start < 5000) {
        // oxlint-disable-next-line no-await-in-loop -- waits for a pause in typing, polling until it comes.
        await sleep(100);
      }

      view = this.editorFor(path);
    }

    if (view) {
      const merged = mergeFile(
        path,
        base,
        view.editor.getValue(),
        theirs,
        parseYaml
      );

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

    let merged: string | null = null;
    await this.app.vault.process(
      file,
      (current) =>
        (merged = mergeFile(path, base, current, theirs, parseYaml)) ?? current
    );

    return merged;
  }

  private massDeletion(count: number) {
    let known = 0;

    for (const entry of this.state.files.values()) {
      if (entry.blobId !== null) {
        known += 1;
      }
    }

    return count > MASS_DELETION_FILES && count > known * MASS_DELETION_SHARE;
  }

  private async remember(path: string, version: number, blobId: string | null) {
    const stat = this.app.vault.getFileByPath(path)?.stat;
    await this.state.set(path, {
      version,
      blobId,
      mtime: stat?.mtime ?? 0,
      size: stat?.size ?? 0,
    });
  }

  // WARNING: not a note in reading view; Obsidian does not save its hidden editor, so a change there never reaches the file.
  private editorFor(path: string) {
    if (!isText(path)) {
      return null;
    }

    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (
        leaf.view instanceof MarkdownView &&
        leaf.view.file?.path === path &&
        leaf.view.getMode() === "source"
      ) {
        return leaf.view;
      }
    }

    return null;
  }

  private async readLocal(path: string) {
    if (isFolder(path)) {
      return this.exists(path)
        ? { data: new ArrayBuffer(0), mtime: 0, size: 0 }
        : null;
    }

    const file = this.app.vault.getFileByPath(path);

    if (!file) {
      return null;
    }

    const view = this.editorFor(path);

    const data = view
      ? toData(view.editor.getValue())
      : await this.app.vault.readBinary(file);

    return { data, mtime: file.stat.mtime, size: file.stat.size };
  }

  // WARNING: an open note is saved at once, as the file must hold what is remembered as synchronised.
  private async writeLocal(path: string, data: ArrayBuffer, mtime?: number) {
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

    const folder = path.includes("/")
      ? path.slice(0, path.lastIndexOf("/"))
      : "";

    if (folder && !this.app.vault.getFolderByPath(folder)) {
      await this.app.vault.createFolder(folder);
    }

    await this.app.vault.createBinary(path, data, options);
  }
}
