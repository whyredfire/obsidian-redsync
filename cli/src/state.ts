import { Database } from "bun:sqlite";
import type { Cursor, Entry } from "../../plugin/src/state";

/** The local sync state in SQLite, mirrored in memory: the Linux client's counterpart of the plug-in's LocalState. */
export class SqliteState {
    private constructor(
        private readonly db: Database,
        readonly files: Map<string, Entry>,
        public cursor: Cursor,
    ) {}

    static open(file: string): SqliteState {
        const db = new Database(file, { create: true, strict: true });
        // Like the plug-in's relaxed writes: a write lost in a crash only means that file is compared with the server again.
        db.run("PRAGMA journal_mode = WAL");
        db.run("PRAGMA synchronous = NORMAL");
        db.run("CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, entry TEXT NOT NULL)");
        db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        const rows = db.query<{ path: string; entry: string }, []>("SELECT path, entry FROM files").all();
        const files = new Map(rows.map((row) => [row.path, JSON.parse(row.entry) as Entry]));
        const cursor = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'cursor'").get();
        return new SqliteState(db, files, cursor ? (JSON.parse(cursor.value) as Cursor) : { epoch: null, seq: 0 });
    }

    get(path: string): Entry | undefined {
        return this.files.get(path);
    }

    async set(path: string, entry: Entry): Promise<void> {
        this.files.set(path, entry);
        this.db.run("INSERT OR REPLACE INTO files (path, entry) VALUES (?, ?)", [path, JSON.stringify(entry)]);
    }

    async remove(path: string): Promise<void> {
        this.files.delete(path);
        this.db.run("DELETE FROM files WHERE path = ?", [path]);
    }

    async setCursor(cursor: Cursor): Promise<void> {
        this.cursor = cursor;
        this.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('cursor', ?)", [JSON.stringify(cursor)]);
    }

    close(): void {
        this.db.close();
    }
}
