/** What this device last agreed with the server, per path. */
export interface Entry {
  version: number;
  /** null: deleted. */
  blobId: string | null;
  /** The file's mtime and size on disk at that point, to skip hashing unchanged files. */
  mtime: number;
  size: number;
}

export interface Cursor {
  /** null until the first reconciliation. */
  epoch: string | null;
  seq: number;
}

/** What the engine needs of the local state; Obsidian keeps it in IndexedDB (clients/plugin/src/state.ts), the Linux client in SQLite (clients/cli/src/state.ts). */
export interface SyncState {
  readonly files: Map<string, Entry>;
  cursor: Cursor;
  get: (path: string) => Entry | undefined;
  set: (path: string, entry: Entry) => Promise<void>;
  remove: (path: string) => Promise<void>;
  setCursor: (cursor: Cursor) => Promise<void>;
  close: () => void;
}
