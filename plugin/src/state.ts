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

const done = <T>(request: IDBRequest<T>) =>
  // oxlint-disable-next-line promise/avoid-new -- IndexedDB reports through events; this adapts one request to a promise.
  new Promise<T>((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });

/** The local sync state in IndexedDB, mirrored in memory. */
export class LocalState {
  private readonly db: IDBDatabase;
  readonly files: Map<string, Entry>;
  public cursor: Cursor;

  private constructor(
    db: IDBDatabase,
    files: Map<string, Entry>,
    cursor: Cursor
  ) {
    this.db = db;
    this.files = files;
    this.cursor = cursor;
  }

  static async open(name: string) {
    const opening = indexedDB.open(name, 1);
    opening.addEventListener("upgradeneeded", () => {
      opening.result.createObjectStore("files");
      opening.result.createObjectStore("meta");
    });

    const db = await done(opening);
    const read = db.transaction(["files", "meta"], "readonly");

    const [keys, values, cursor] = await Promise.all([
      done(read.objectStore("files").getAllKeys()),
      done(read.objectStore("files").getAll()),
      done(read.objectStore("meta").get("cursor")),
    ]);

    const files = new Map(
      // SAFETY: the files store only holds Entry values, written by set.
      keys.map((key, i) => [String(key), values[i] as Entry])
    );

    return new LocalState(
      db,
      files,
      // SAFETY: the meta store's cursor key only holds a Cursor, written by setCursor.
      (cursor as Cursor | undefined) ?? { epoch: null, seq: 0 }
    );
  }

  get(path: string) {
    return this.files.get(path);
  }

  async set(path: string, entry: Entry) {
    this.files.set(path, entry);
    await this.write("files", (store) => store.put(entry, path));
  }

  async remove(path: string) {
    this.files.delete(path);
    await this.write("files", (store) => store.delete(path));
  }

  async setCursor(cursor: Cursor) {
    this.cursor = cursor;
    await this.write("meta", (store) => store.put(cursor, "cursor"));
  }

  close() {
    this.db.close();
  }

  private write(store: string, action: (store: IDBObjectStore) => void) {
    const tx = this.db.transaction(store, "readwrite", {
      durability: "relaxed",
    });

    action(tx.objectStore(store));

    // oxlint-disable-next-line promise/avoid-new -- IndexedDB reports through events; this adapts one transaction to a promise.
    return new Promise<void>((resolve, reject) => {
      tx.addEventListener("complete", () => resolve());
      tx.addEventListener("error", () => reject(tx.error));
      tx.addEventListener("abort", () => reject(tx.error));
    });
  }
}

/** What the engine needs of the local state; Obsidian keeps it in IndexedDB (LocalState), the Linux client in SQLite. */
export type SyncState = Pick<
  LocalState,
  "files" | "cursor" | "get" | "set" | "remove" | "setCursor" | "close"
>;
