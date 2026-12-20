import type { Codec } from "@redsync/shared/codec";
import type { Share } from "@redsync/shared/protocol/Share";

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

export const inside = (path: string, folder: string) =>
  path.startsWith(`${folder}/`) && path !== `${folder}/`;

/** Whether `path` belongs to the vault's own engine: not the folder of a share, nor anything in it. */
export const ownedByVault = (path: string, folders: Iterable<string>) => {
  for (const folder of folders) {
    if (path === `${folder}/` || inside(path, folder)) {
      return false;
    }
  }

  return true;
};

/** Why a folder cannot be shared, or null when it can. */
export const cannotShare = (folder: string, folders: Iterable<string>) => {
  if (folder === "" || folder === "/") {
    return "The whole vault cannot be shared; choose a folder in it.";
  }

  for (const other of folders) {
    if (other === folder) {
      return "This folder is shared already.";
    }

    if (folder.startsWith(`${other}/`)) {
      return "This folder is inside a shared folder.";
    }

    if (other.startsWith(`${folder}/`)) {
      return "This folder holds a shared folder.";
    }
  }

  return null;
};

/** For a folder renamed from `from` to `to`: where `folder` is now, or null when the rename did not move it. */
export const movedTo = (folder: string, from: string, to: string) => {
  if (folder === from) {
    return to;
  }

  return folder.startsWith(`${from}/`) ? to + folder.slice(from.length) : null;
};

/**
 * The share's codec, seen from the vault: paths go to the server relative to the shared folder, so the Linux client
 * holds them at the root of its own folder, and a rename of the folder changes nothing on the server.
 */
export const scopedCodec = (codec: Codec, folder: () => string) => {
  const strip = (path: string) => {
    if (!inside(path, folder())) {
      throw new Error(`${path} is not in the shared folder.`);
    }

    return path.slice(folder().length + 1);
  };

  return {
    ...codec,
    pathId: async (path) => await codec.pathId(strip(path)),
    encodeMeta: async (meta) =>
      await codec.encodeMeta({ ...meta, path: strip(meta.path) }),
    decodeMeta: async (meta) => {
      const decoded = await codec.decodeMeta(meta);

      return { ...decoded, path: `${folder()}/${decoded.path}` };
    },
  } satisfies Codec;
};

export const openSeal = async (codec: Codec, seal: string) => {
  // SAFETY: the path, the part the vault trusts, is checked just below; the passphrase is written only by sealOf.
  const content = JSON.parse(await codec.unseal(seal)) as SealContent;

  if (
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- this is the parse at the I/O boundary: a sealed record from the server.
    typeof content.path !== "string" ||
    !content.path ||
    content.path.startsWith("/") ||
    content.path.endsWith("/")
  ) {
    throw new Error("The shared folder's record is damaged.");
  }

  return content;
};

export const sealOf = (codec: Codec, content: SealContent) =>
  codec.seal(JSON.stringify(content));

/** A random passphrase for a new share: it is never typed, only sealed and passed on. */
export const newSharePassphrase = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
