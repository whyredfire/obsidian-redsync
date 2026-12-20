// oxlint-disable max-classes-per-file -- stands in for the obsidian package, which exports these classes from one module
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import nodePath from "node:path";

export interface Stat {
  ctime: number;
  mtime: number;
  size: number;
}

export class TAbstractFile {
  path: string;
  parent: TFolder | null;

  constructor(path: string, parent: TFolder | null) {
    this.path = path;
    this.parent = parent;
  }

  get name() {
    return this.path.slice(this.path.lastIndexOf("/") + 1);
  }
}

export class TFile extends TAbstractFile {
  stat: Stat;

  constructor(path: string, parent: TFolder | null, stat: Stat) {
    super(path, parent);
    this.stat = stat;
  }
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
  isRoot() {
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
  getValue: () => string;
  offsetToPos: (offset: number) => EditorPosition;
  transaction: (transaction: { changes: EditorChange[] }) => void;
}

/** There is no editor here: no note is ever open, so the engine always reads and writes the files. */
export class MarkdownView {
  editor!: Editor;
  file: TFile | null = null;
  // oxlint-disable-next-line class-methods-use-this -- an instance method in Obsidian's API
  getMode() {
    return "source";
  }

  // oxlint-disable-next-line class-methods-use-this -- an instance method in Obsidian's API
  save() {
    return Promise.resolve();
  }
}

const NARROW_SPACES = /[\u00A0\u202F]/gu;

/** Obsidian's own rules: one slash between names, none at either end, no non-breaking spaces, NFC. */
export const normalizePath = (path: string) => {
  const trimmed = path
    .replaceAll(/[\\/]+/gu, "/")
    .replaceAll(/^\/+|\/+$/gu, "");

  return (trimmed === "" ? "/" : trimmed)
    .replaceAll(NARROW_SPACES, " ")
    .normalize("NFC");
};

// WARNING: Bun's YAML 1.2 parser, not Obsidian's; frontmatter one accepts and the other refuses merges differently here.
export const parseYaml = (text: string) => Bun.YAML.parse(text);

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
  readonly json: unknown;
}

const REQUEST_TIMEOUT_MS = 10 * 60_000;
const ANSWER_TIMEOUT_MS = 60_000;

export const requestUrl = async (request: RequestUrlParam) => {
  const unanswered = new AbortController();

  const timer = setTimeout(
    () => unanswered.abort(new Error("no answer from the server")),
    ANSWER_TIMEOUT_MS
  );

  const contentType: Record<string, string> = {};

  if (request.contentType) {
    contentType["content-type"] = request.contentType;
  }

  const response = await fetch(request.url, {
    method: request.method ?? "GET",
    headers: { ...contentType, ...request.headers },
    body: request.body,
    // WARNING: keep a new connection per request; Bun keeps pooled connections that a network change (a new address) left dead.
    keepalive: false,
    signal: AbortSignal.any([
      unanswered.signal,
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ]),
  }).finally(() => clearTimeout(timer));

  const arrayBuffer = await response.arrayBuffer();
  const text = new TextDecoder().decode(arrayBuffer);

  if (request.throw !== false && response.status >= 400) {
    throw new Error(`Request failed, status ${response.status}`);
  }

  const result: RequestUrlResponse = {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    arrayBuffer,
    text,
    get json() {
      return JSON.parse(text);
    },
  };

  return result;
};

const statOf = (absolute: string) => {
  const stat = statSync(absolute);

  return {
    ctime: Math.round(stat.ctimeMs),
    mtime: Math.round(stat.mtimeMs),
    size: stat.size,
  };
};

const promised = <T>(work: () => T) => {
  try {
    return Promise.resolve(work());
  } catch (error) {
    return Promise.reject(error);
  }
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
  private listeners: ((file: TAbstractFile) => void)[] = [];
  readonly adapter = {
    write: (path: string, data: string) =>
      promised(() => writeFileSync(this.absolute(path), data)),
    exists: (path: string, _sensitive?: boolean) =>
      promised(() => existsSync(this.absolute(path))),
    remove: (path: string) =>
      promised(() => rmSync(this.absolute(path), { force: true })),
  };

  readonly base: string;

  constructor(base: string) {
    this.base = base;
    this.realBase = realpathSync(base);
    this.rescan();
  }

  on(listener: (file: TAbstractFile) => void) {
    this.listeners.push(listener);
  }

  private changed(file: TAbstractFile) {
    for (const listener of this.listeners) {
      listener(file);
    }
  }

  getFiles() {
    return [...this.index.values()].filter(
      (file): file is TFile => file instanceof TFile
    );
  }

  getAllFolders() {
    return [...this.index.values()].filter(
      (file): file is TFolder => file instanceof TFolder
    );
  }

  getAbstractFileByPath(path: string) {
    return this.index.get(path) ?? null;
  }

  getFileByPath(path: string) {
    const file = this.index.get(path);

    return file instanceof TFile ? file : null;
  }

  getFolderByPath(path: string) {
    if (path === "/" || path === "") {
      return this.root;
    }

    const folder = this.index.get(path);

    return folder instanceof TFolder ? folder : null;
  }

  /**
   * Throws for a name this folder must not take from another device: one that would land outside the folder,
   * or be hidden (and so could overwrite this device's own state in ".redsync").
   */
  // oxlint-disable-next-line class-methods-use-this -- the engine calls it on the vault, as an optional vault method
  checkPath(path: string) {
    if (
      path.includes("\0") ||
      path.split("/").some((name) => name === "" || name.startsWith("."))
    ) {
      throw new Error(`${path} is not a name this device accepts.`);
    }
  }

  createFolder(path: string) {
    return promised(() => {
      this.checkPath(path);
      mkdirSync(this.writable(path), { recursive: true });
      // SAFETY: mkdirSync just made a folder at this path, so add() indexes a TFolder.
      const folder = this.add(path) as TFolder;
      this.changed(folder);

      return folder;
    });
  }

  createBinary(path: string, data: ArrayBuffer, options?: { mtime?: number }) {
    return promised(() => {
      if (this.index.has(path) || existsSync(this.absolute(path))) {
        throw new Error("File already exists.");
      }

      this.writeFile(path, data, options?.mtime);
      // SAFETY: writeFile just wrote a file at this path, so add() indexes a TFile.
      const file = this.add(path) as TFile;
      this.changed(file);

      return file;
    });
  }

  modifyBinary(file: TFile, data: ArrayBuffer, options?: { mtime?: number }) {
    return promised(() => {
      this.writeFile(file.path, data, options?.mtime);
      file.stat = statOf(this.absolute(file.path));
      this.changed(file);
    });
  }

  readBinary(file: TFile) {
    return promised(() => {
      const data = readFileSync(this.absolute(file.path));

      // SAFETY: readFileSync allocates an ArrayBuffer, never a SharedArrayBuffer.
      return data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength
      ) as ArrayBuffer;
    });
  }

  /** Read, change, and write with nothing in between, as Obsidian's process does. */
  process(file: TFile, change: (data: string) => string) {
    return promised(() => {
      const current = readFileSync(this.absolute(file.path), "utf-8");
      const next = change(current);

      if (next !== current) {
        this.writeFile(
          file.path,
          // SAFETY: TextEncoder allocates an ArrayBuffer, never a SharedArrayBuffer.
          new TextEncoder().encode(next).buffer as ArrayBuffer
        );
        file.stat = statOf(this.absolute(file.path));
        this.changed(file);
      }

      return next;
    });
  }

  /** Into the vault's own ".trash" folder, as Obsidian does with 'Move to Obsidian trash'. */
  trash(file: TAbstractFile, _system: boolean) {
    return promised(() => {
      const inTrash = nodePath.join(this.realBase, ".trash", file.path);
      const target = existsSync(inTrash) ? `${inTrash} ${Date.now()}` : inTrash;

      mkdirSync(nodePath.dirname(target), { recursive: true });
      renameSync(this.absolute(file.path), target);
      this.changed(this.forget(file));
    });
  }

  /**
   * Brings the index in line with the disk and returns what changed since it last was. Throws when the folder
   * itself is gone (an unmounted disk), rather than reporting every file as deleted.
   */
  rescan() {
    if (!statSync(this.realBase).isDirectory()) {
      throw new Error(`${this.base} is not a folder.`);
    }

    const events: [VaultEvent, TAbstractFile][] = [];
    const seen = new Set<string>();

    const walk = (folder: string) => {
      for (const entry of readdirSync(nodePath.join(this.realBase, folder), {
        withFileTypes: true,
      })) {
        if (entry.name.startsWith(".")) {
          continue;
        }

        // WARNING: leave symbolic links alone; following them could reach outside the folder.
        if (!entry.isDirectory() && !entry.isFile()) {
          continue;
        }

        const path = folder ? `${folder}/${entry.name}` : entry.name;
        seen.add(path);
        const known = this.index.get(path);

        if (entry.isDirectory()) {
          if (!(known instanceof TFolder)) {
            if (known) {
              events.push(["delete", this.forget(known)]);
            }

            events.push(["create", this.add(path)]);
          }

          walk(path);
          continue;
        }

        let stat: Stat;

        try {
          stat = statOf(nodePath.join(this.realBase, path));
        } catch {
          continue;
        }

        if (!(known instanceof TFile)) {
          if (known) {
            events.push(["delete", this.forget(known)]);
          }

          events.push(["create", this.add(path, stat)]);
        } else if (
          known.stat.mtime !== stat.mtime ||
          known.stat.size !== stat.size
        ) {
          known.stat = stat;
          events.push(["modify", known]);
        }
      }
    };

    walk("");

    for (const [path, file] of this.index) {
      if (!seen.has(path) && this.index.has(path)) {
        events.push(["delete", this.forget(file)]);
      }
    }

    return events;
  }

  private absolute(path: string) {
    const absolute = nodePath.resolve(this.realBase, path);

    if (
      absolute !== this.realBase &&
      !absolute.startsWith(this.realBase + nodePath.sep)
    ) {
      throw new Error(`${path} is outside the vault.`);
    }

    return absolute;
  }

  private writable(path: string) {
    const absolute = this.absolute(path);
    let existing = nodePath.dirname(absolute);

    while (!existsSync(existing)) {
      existing = nodePath.dirname(existing);
    }

    const real = realpathSync(existing);

    if (
      real !== this.realBase &&
      !real.startsWith(this.realBase + nodePath.sep)
    ) {
      throw new Error(`${path} is outside the vault.`);
    }

    if (existsSync(absolute) && lstatSync(absolute).isSymbolicLink()) {
      throw new Error(`${path} is a link.`);
    }

    return absolute;
  }

  // WARNING: write through a hidden temporary file and a rename, so nothing ever reads half a note.
  private writeFile(path: string, data: ArrayBuffer, mtime?: number) {
    this.checkPath(path);
    const absolute = this.writable(path);
    mkdirSync(nodePath.dirname(absolute), { recursive: true });

    if (path.includes("/")) {
      this.add(path.slice(0, path.lastIndexOf("/")));
    }

    const temporary = nodePath.join(
      this.realBase,
      this.configDir,
      `write-${crypto.randomUUID()}`
    );

    writeFileSync(temporary, new Uint8Array(data));

    if (mtime) {
      utimesSync(temporary, new Date(), new Date(mtime));
    }

    renameSync(temporary, absolute);
  }

  private add(path: string, stat?: Stat): TAbstractFile {
    const known = this.index.get(path);
    const isFolder = statSync(nodePath.join(this.realBase, path)).isDirectory();

    if (known && known instanceof TFolder === isFolder) {
      if (known instanceof TFile) {
        known.stat = stat ?? statOf(nodePath.join(this.realBase, path));
      }

      return known;
    }

    if (known) {
      this.forget(known);
    }

    const slash = path.lastIndexOf("/");

    // SAFETY: the folder holding a path on disk is a folder, so add() indexes a TFolder.
    const parent =
      slash === -1 ? this.root : (this.add(path.slice(0, slash)) as TFolder);

    const file = isFolder
      ? new TFolder(path, parent)
      : new TFile(
          path,
          parent,
          stat ?? statOf(nodePath.join(this.realBase, path))
        );

    parent.children.push(file);
    this.index.set(path, file);

    return file;
  }

  private forget(file: TAbstractFile) {
    if (file instanceof TFolder) {
      for (const child of file.children) {
        this.forget(child);
      }
    }

    this.index.delete(file.path);

    if (file.parent) {
      file.parent.children = file.parent.children.filter(
        (child) => child !== file
      );
    }

    return file;
  }
}

const NO_LEAVES: { view: unknown }[] = [];

export class App {
  readonly vault: Vault;
  readonly fileManager = {
    trashFile: (file: TAbstractFile) => this.vault.trash(file, false),
  };
  readonly workspace = {
    getLeavesOfType: (_type: string) => NO_LEAVES,
  };

  constructor(base: string) {
    this.vault = new Vault(base);
  }
}
