import { Database } from "bun:sqlite";

import type { Cursor, Entry } from "../../plugin/src/state";

/** The local sync state in SQLite, mirrored in memory: the Linux client's counterpart of the plug-in's LocalState. */
export class SqliteState {
  private readonly db: Database;
  readonly files: Map<string, Entry>;
  cursor: Cursor;

  private constructor(db: Database, files: Map<string, Entry>, cursor: Cursor) {
    this.db = db;
    this.files = files;
    this.cursor = cursor;
  }

  static open(file: string) {
    const db = new Database(file, { create: true, strict: true });
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA synchronous = NORMAL");
    db.run(
      "CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, entry TEXT NOT NULL)"
    );
    db.run(
      "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
    );

    const rows = db
      .query<{ path: string; entry: string }, []>(
        "SELECT path, entry FROM files"
      )
      .all();

    const files = new Map(
      rows.map((row) => [
        row.path,
        // SAFETY: every row was written by set() as JSON.stringify of an Entry.
        JSON.parse(row.entry) as Entry,
      ])
    );

    const cursor = db
      .query<{ value: string }, []>(
        "SELECT value FROM meta WHERE key = 'cursor'"
      )
      .get();

    return new SqliteState(
      db,
      files,
      // SAFETY: the cursor row is only written by setCursor() as JSON.stringify of a Cursor.
      cursor ? (JSON.parse(cursor.value) as Cursor) : { epoch: null, seq: 0 }
    );
  }

  get(path: string) {
    return this.files.get(path);
  }

  set(path: string, entry: Entry) {
    this.files.set(path, entry);
    this.db.run("INSERT OR REPLACE INTO files (path, entry) VALUES (?, ?)", [
      path,
      JSON.stringify(entry),
    ]);

    return Promise.resolve();
  }

  remove(path: string) {
    this.files.delete(path);
    this.db.run("DELETE FROM files WHERE path = ?", [path]);

    return Promise.resolve();
  }

  setCursor(cursor: Cursor) {
    this.cursor = cursor;
    this.db.run(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('cursor', ?)",
      [JSON.stringify(cursor)]
    );

    return Promise.resolve();
  }

  close() {
    this.db.close();
  }
}
