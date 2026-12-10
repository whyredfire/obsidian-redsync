// What the shared sync code (plugin/src) uses of Obsidian, on a plain folder. The build points every "obsidian"
// import here; a call the engine starts making that is missing here fails the type check of the client.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export interface Stat {
    ctime: number;
    mtime: number;
    size: number;
}

export class TAbstractFile {
    constructor(
        public path: string,
        public parent: TFolder | null,
    ) {}
    get name(): string {
        return this.path.slice(this.path.lastIndexOf("/") + 1);
    }
}

export class TFile extends TAbstractFile {
    constructor(
        path: string,
        parent: TFolder | null,
        public stat: Stat,
    ) {
        super(path, parent);
    }
}

export class TFolder extends TAbstractFile {
    children: TAbstractFile[] = [];
    isRoot(): boolean {
        return this.path === "/";
    }
}

export interface EditorPosition {
    line: number;
    ch: number;
}
export interface EditorChange {
    from: EditorPosition;
    to?: EditorPosition;
    text: string;
}
export interface Editor {
    getValue(): string;
    offsetToPos(offset: number): EditorPosition;
    transaction(transaction: { changes: EditorChange[] }): void;
}

/** There is no editor here: no note is ever open, so the engine always reads and writes the files. */
export class MarkdownView {
    editor!: Editor;
    file: TFile | null = null;
    getMode(): string {
        return "source";
    }
    async save(): Promise<void> {}
}

const NARROW_SPACES = new RegExp("[" + String.fromCharCode(0xa0, 0x202f) + "]", "g");

/** Obsidian's own rules: one slash between names, none at either end, no non-breaking spaces, NFC. */
export function normalizePath(path: string): string {
    path = path.replace(/([\\/])+/g, "/").replace(/(^\/+|\/+$)/g, "");
    if (path === "") path = "/";
    return path.replace(NARROW_SPACES, " ").normalize("NFC");
}

// shortcut: Bun's YAML 1.2 parser, not Obsidian's; frontmatter one accepts and the other refuses merges differently here (rare), match Obsidian's parser if that shows up.
export const parseYaml = (text: string): unknown => Bun.YAML.parse(text);

export interface RequestUrlParam {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string | ArrayBuffer;
    contentType?: string;
    throw?: boolean;
}

export interface RequestUrlResponse {
    status: number;
    headers: Record<string, string>;
    arrayBuffer: ArrayBuffer;
    text: string;
    readonly json: any;
}

/** Long enough for the largest file the server takes on a slow line; a request that hangs must not stop sync forever. */
const REQUEST_TIMEOUT_MS = 10 * 60_000;
/** The server answers at once; no answer means the connection is dead. */
const ANSWER_TIMEOUT_MS = 60_000;

export async function requestUrl(request: RequestUrlParam): Promise<RequestUrlResponse> {
    const unanswered = new AbortController();
    const timer = setTimeout(() => unanswered.abort(new Error("no answer from the server")), ANSWER_TIMEOUT_MS);
    const response = await fetch(request.url, {
        method: request.method ?? "GET",
        headers: { ...(request.contentType ? { "content-type": request.contentType } : {}), ...request.headers },
        body: request.body,
        // shortcut: a new connection per request (a TLS handshake each), because Bun keeps pooled connections that a network change (a new address) left dead; reuse them again if Bun drops those itself.
        keepalive: false,
        signal: AbortSignal.any([unanswered.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    }).finally(() => clearTimeout(timer));
    const arrayBuffer = await response.arrayBuffer();
    const text = new TextDecoder().decode(arrayBuffer);
    if (request.throw !== false && response.status >= 400) throw new Error(`Request failed, status ${response.status}`);
    return {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        arrayBuffer,
        text,
        get json() {
            return JSON.parse(text);
        },
    };
}

const statOf = (absolute: string): Stat => {
    const stat = statSync(absolute);
    return { ctime: Math.round(stat.ctimeMs), mtime: Math.round(stat.mtimeMs), size: stat.size };
};

export type VaultEvent = "create" | "modify" | "delete";

/**
 * The vault: a folder on disk, with an index kept in memory as Obsidian does, so lookups need no disk access.
 * Hidden names (".obsidian", ".trash", ".redsync", ".git", editors' temporary files) are not part of it, as in Obsidian.
 */
export class Vault {
    readonly configDir = ".redsync";
    readonly root = new TFolder("/", null);
    private index = new Map<string, TAbstractFile>();
    private readonly realBase: string;
    /** Told of every change made through the vault, as Obsidian's vault events are: the engine relies on them to upload what it wrote itself (a merge, a conflicted copy). */
    private listeners: ((file: TAbstractFile) => void)[] = [];
    readonly adapter = {
        write: async (path: string, data: string) => writeFileSync(this.absolute(path), data),
        exists: async (path: string, _sensitive?: boolean) => existsSync(this.absolute(path)),
        remove: async (path: string) => rmSync(this.absolute(path), { force: true }),
    };

    constructor(readonly base: string) {
        this.realBase = realpathSync(base);
        this.rescan();
    }

    on(listener: (file: TAbstractFile) => void): void {
        this.listeners.push(listener);
    }

    private changed(file: TAbstractFile): void {
        for (const listener of this.listeners) listener(file);
    }

    getFiles(): TFile[] {
        return [...this.index.values()].filter((file): file is TFile => file instanceof TFile);
    }

    getAllFolders(): TFolder[] {
        return [...this.index.values()].filter((file): file is TFolder => file instanceof TFolder);
    }

    getAbstractFileByPath(path: string): TAbstractFile | null {
        return this.index.get(path) ?? null;
    }

    getFileByPath(path: string): TFile | null {
        const file = this.index.get(path);
        return file instanceof TFile ? file : null;
    }

    getFolderByPath(path: string): TFolder | null {
        if (path === "/" || path === "") return this.root;
        const folder = this.index.get(path);
        return folder instanceof TFolder ? folder : null;
    }

    /**
     * Throws for a name this folder must not take from another device: one that would land outside the folder,
     * or be hidden (and so could overwrite this device's own state in ".redsync").
     */
    checkPath(path: string): void {
        if (path.includes("\0") || path.split("/").some((name) => name === "" || name.startsWith("."))) {
            throw new Error(`${path} is not a name this device accepts.`);
        }
    }

    async createFolder(path: string): Promise<TFolder> {
        this.checkPath(path);
        mkdirSync(this.writable(path), { recursive: true });
        const folder = this.add(path) as TFolder;
        this.changed(folder);
        return folder;
    }

    async createBinary(path: string, data: ArrayBuffer, options?: { mtime?: number }): Promise<TFile> {
        if (this.index.has(path) || existsSync(this.absolute(path))) throw new Error("File already exists.");
        this.writeFile(path, data, options?.mtime);
        const file = this.add(path) as TFile;
        this.changed(file);
        return file;
    }

    async modifyBinary(file: TFile, data: ArrayBuffer, options?: { mtime?: number }): Promise<void> {
        this.writeFile(file.path, data, options?.mtime);
        file.stat = statOf(this.absolute(file.path));
        this.changed(file);
    }

    async readBinary(file: TFile): Promise<ArrayBuffer> {
        const data = readFileSync(this.absolute(file.path));
        return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    }

    /** Read, change, and write with nothing in between, as Obsidian's process does. */
    async process(file: TFile, change: (data: string) => string): Promise<string> {
        const current = readFileSync(this.absolute(file.path), "utf8");
        const next = change(current);
        if (next !== current) {
            this.writeFile(file.path, new TextEncoder().encode(next).buffer as ArrayBuffer);
            file.stat = statOf(this.absolute(file.path));
            this.changed(file);
        }
        return next;
    }

    /** Into the vault's own ".trash" folder, as Obsidian does with 'Move to Obsidian trash'. */
    async trash(file: TAbstractFile, _system: boolean): Promise<void> {
        let target = join(this.realBase, ".trash", file.path);
        if (existsSync(target)) target += ` ${Date.now()}`;
        mkdirSync(dirname(target), { recursive: true });
        renameSync(this.absolute(file.path), target);
        this.changed(this.forget(file));
    }

    /**
     * Brings the index in line with the disk and returns what changed since it last was. Throws when the folder
     * itself is gone (an unmounted disk), rather than reporting every file as deleted.
     */
    rescan(): [VaultEvent, TAbstractFile][] {
        if (!statSync(this.realBase).isDirectory()) throw new Error(`${this.base} is not a folder.`);
        const events: [VaultEvent, TAbstractFile][] = [];
        const seen = new Set<string>();
        const walk = (folder: string) => {
            for (const entry of readdirSync(join(this.realBase, folder), { withFileTypes: true })) {
                if (entry.name.startsWith(".")) continue;
                // Symbolic links are left alone: following them could reach outside the folder.
                if (!entry.isDirectory() && !entry.isFile()) continue;
                const path = folder ? `${folder}/${entry.name}` : entry.name;
                seen.add(path);
                const known = this.index.get(path);
                if (entry.isDirectory()) {
                    if (!(known instanceof TFolder)) {
                        if (known) events.push(["delete", this.forget(known)]);
                        events.push(["create", this.add(path)]);
                    }
                    walk(path);
                    continue;
                }
                let stat: Stat;
                try {
                    stat = statOf(join(this.realBase, path));
                } catch {
                    continue; // Deleted while being listed: the next scan sees it gone.
                }
                if (!(known instanceof TFile)) {
                    if (known) events.push(["delete", this.forget(known)]);
                    events.push(["create", this.add(path, stat)]);
                } else if (known.stat.mtime !== stat.mtime || known.stat.size !== stat.size) {
                    known.stat = stat;
                    events.push(["modify", known]);
                }
            }
        };
        walk("");
        for (const [path, file] of [...this.index]) if (!seen.has(path) && this.index.has(path)) events.push(["delete", this.forget(file)]);
        return events;
    }

    private absolute(path: string): string {
        const absolute = resolve(this.realBase, path);
        if (absolute !== this.realBase && !absolute.startsWith(this.realBase + sep)) throw new Error(`${path} is outside the vault.`);
        return absolute;
    }

    /** Where to write a path, after checking that no folder on the way leads outside the vault through a link. */
    private writable(path: string): string {
        const absolute = this.absolute(path);
        let existing = dirname(absolute);
        while (!existsSync(existing)) existing = dirname(existing);
        const real = realpathSync(existing);
        if (real !== this.realBase && !real.startsWith(this.realBase + sep)) throw new Error(`${path} is outside the vault.`);
        if (existsSync(absolute) && lstatSync(absolute).isSymbolicLink()) throw new Error(`${path} is a link.`);
        return absolute;
    }

    /** Through a hidden temporary file and a rename, so nothing ever reads half a note. */
    private writeFile(path: string, data: ArrayBuffer, mtime?: number): void {
        this.checkPath(path);
        const absolute = this.writable(path);
        mkdirSync(dirname(absolute), { recursive: true });
        if (path.includes("/")) this.add(path.slice(0, path.lastIndexOf("/")));
        const temporary = join(this.realBase, this.configDir, `write-${crypto.randomUUID()}`);
        writeFileSync(temporary, new Uint8Array(data));
        if (mtime) utimesSync(temporary, new Date(), new Date(mtime));
        renameSync(temporary, absolute);
    }

    /** Adds a path on disk (and the folders above it) to the index; a file's stat is read unless given. */
    private add(path: string, stat?: Stat): TAbstractFile {
        const known = this.index.get(path);
        const isFolder = statSync(join(this.realBase, path)).isDirectory();
        if (known && known instanceof TFolder === isFolder) {
            if (known instanceof TFile) known.stat = stat ?? statOf(join(this.realBase, path));
            return known;
        }
        if (known) this.forget(known);
        const slash = path.lastIndexOf("/");
        const parent = slash < 0 ? this.root : (this.add(path.slice(0, slash)) as TFolder);
        const file = isFolder ? new TFolder(path, parent) : new TFile(path, parent, stat ?? statOf(join(this.realBase, path)));
        parent.children.push(file);
        this.index.set(path, file);
        return file;
    }

    private forget(file: TAbstractFile): TAbstractFile {
        if (file instanceof TFolder) for (const child of [...file.children]) this.forget(child);
        this.index.delete(file.path);
        if (file.parent) file.parent.children = file.parent.children.filter((child) => child !== file);
        return file;
    }
}

export class App {
    readonly vault: Vault;
    readonly fileManager: { trashFile(file: TAbstractFile): Promise<void> };
    readonly workspace = { getLeavesOfType: (_type: string): { view: unknown }[] => [] };

    constructor(base: string) {
        this.vault = new Vault(base);
        this.fileManager = { trashFile: (file) => this.vault.trash(file, false) };
    }
}
