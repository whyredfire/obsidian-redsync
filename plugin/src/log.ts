/** Marks a path in a log message, so that a log leaving the device can replace it with a code. */
export const named = (path: string) => `\u2068${path}\u2069`;

/** The message as shown on this device: marks removed. */
export const plain = (message: string) => message.replace(/[\u2068\u2069]/g, "");

/**
 * Returns a function that takes personal data out of a log line before it leaves the device (the detailed log file,
 * the debug report): every path in the vault and every file name becomes a code, and each of `hidden` (the
 * server's address, the vault's folder on disk) becomes "<hidden>". A path keeps its code for as long as `salt`
 * does, and its extension stays readable.
 */
export function redactor(paths: Iterable<string>, salt: string, hidden: string[]): (line: string) => string {
    // Names by their first three characters, longest first, so a line is scanned once.
    const byStart = new Map<string, string[]>();
    const add = (name: string) => {
        if (name.length < 3) return;
        const list = byStart.get(name.slice(0, 3)) ?? [];
        if (!list.includes(name)) list.push(name);
        byStart.set(name.slice(0, 3), list);
    };
    for (const path of paths) {
        add(path);
        if (!path.endsWith("/")) add(path.slice(path.lastIndexOf("/") + 1));
    }
    for (const list of byStart.values()) list.sort((a, b) => b.length - a.length);
    const secrets = hidden.filter((text) => text.length > 0);
    return (line) => {
        line = line.replace(/\u2068([^\u2069]*)\u2069/g, (_, path: string) => code(path, salt));
        for (const secret of secrets) line = line.split(secret).join("<hidden>");
        let out = "";
        for (let i = 0; i < line.length; ) {
            const name = byStart.get(line.slice(i, i + 3))?.find((candidate) => line.startsWith(candidate, i));
            if (name) {
                out += code(name, salt);
                i += name.length;
            } else {
                out += line[i++];
            }
        }
        return out;
    };
}

/** "[3fa9c2e1b07d.md]" for a file, "[81c0d2aa4e19/]" for a folder. */
function code(name: string, salt: string): string {
    const folder = name.endsWith("/");
    const base = name.slice(name.lastIndexOf("/", name.length - 2) + 1);
    const dot = base.lastIndexOf(".");
    const extension = folder || dot <= 0 ? "" : base.slice(dot);
    return `[${hash(salt + name)}${extension}${folder ? "/" : ""}]`;
}

/** 48 bits of two FNV-1a hashes: enough to tell thousands of names apart, and no guess can be checked without the salt. */
function hash(text: string): string {
    let a = 0x811c9dc5;
    let b = 0x050c5d1f;
    for (let i = 0; i < text.length; i++) {
        a = Math.imul(a ^ text.charCodeAt(i), 0x01000193);
        b = Math.imul(b ^ text.charCodeAt(i), 0x01000193);
    }
    return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0").slice(0, 4);
}
