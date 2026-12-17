// Shared folders (docs/shared-folders.md): a folder of the vault synchronised as a vault of its own, which a Linux
// client can join without being able to read the rest. Obsidian runs one engine per shared folder beside the vault's.
import type { Codec } from "./codec";
import type { Share } from "./protocol/Share";

/** What a share's seal holds, sealed with the parent vault's key. server/src/export.rs reads it too. */
export interface SealContent {
    /** The folder in the vault, without a slash at either end. */
    path: string;
    /** The share's own passphrase; null when the vault is not encrypted. */
    passphrase: string | null;
}

/** A share as this device keeps it: the server's record, where the folder is here, and this device's member. */
export interface KnownShare {
    record: Share;
    path: string;
    passphrase: string | null;
    /** This device's member in the share, once joined. Its token is in secret storage. */
    deviceId?: string;
    /** The folder was renamed here and the server not told yet. */
    moved?: boolean;
    /** Its state is being moved to the folder's new path: its engine must not start until it is done. */
    moving?: boolean;
}

export const inside = (path: string, folder: string) => path.startsWith(`${folder}/`) && path !== `${folder}/`;

/** Whether `path` belongs to the vault's own engine: not the folder of a share, nor anything in it. */
export function ownedByVault(path: string, folders: Iterable<string>): boolean {
    for (const folder of folders) if (path === `${folder}/` || inside(path, folder)) return false;
    return true;
}

/** Why a folder cannot be shared, or null when it can. */
export function cannotShare(folder: string, folders: Iterable<string>): string | null {
    if (folder === "" || folder === "/") return "The whole vault cannot be shared; choose a folder in it.";
    for (const other of folders) {
        if (other === folder) return "This folder is shared already.";
        if (folder.startsWith(`${other}/`)) return "This folder is inside a shared folder.";
        if (other.startsWith(`${folder}/`)) return "This folder holds a shared folder.";
    }
    return null;
}

/** For a folder renamed from `from` to `to`: where `folder` is now, or null when the rename did not move it. */
export function movedTo(folder: string, from: string, to: string): string | null {
    if (folder === from) return to;
    return folder.startsWith(`${from}/`) ? to + folder.slice(from.length) : null;
}

/**
 * The share's codec, seen from the vault: paths go to the server relative to the shared folder, so the Linux client
 * holds them at the root of its own folder, and a rename of the folder changes nothing on the server.
 */
export function scopedCodec(codec: Codec, folder: () => string): Codec {
    const strip = (path: string) => {
        if (!inside(path, folder())) throw new Error(`${path} is not in the shared folder.`);
        return path.slice(folder().length + 1);
    };
    return {
        ...codec,
        pathId: async (path) => codec.pathId(strip(path)),
        encodeMeta: async (meta) => codec.encodeMeta({ ...meta, path: strip(meta.path) }),
        decodeMeta: async (meta) => {
            const decoded = await codec.decodeMeta(meta);
            return { ...decoded, path: `${folder()}/${decoded.path}` };
        },
    };
}

export async function openSeal(codec: Codec, seal: string): Promise<SealContent> {
    const content = JSON.parse(await codec.unseal(seal)) as SealContent;
    if (typeof content.path !== "string" || !content.path || content.path.startsWith("/") || content.path.endsWith("/")) {
        throw new Error("The shared folder's record is damaged.");
    }
    return content;
}

export const sealOf = (codec: Codec, content: SealContent) => codec.seal(JSON.stringify(content));

/** A random passphrase for a new share: it is never typed, only sealed and passed on. */
export function newSharePassphrase(): string {
    return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
