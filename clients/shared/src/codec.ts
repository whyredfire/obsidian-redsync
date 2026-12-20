/** Metadata stored with every version; encrypted along with the content when the vault is. */
export interface Meta {
  path: string;
  mtime: number;
  size: number;
}

/** How paths, content, and metadata are turned into what the server stores. */
export interface Codec {
  pathId: (path: string) => Promise<string>;
  blobId: (data: ArrayBuffer) => Promise<string>;
  encodeBlob: (data: ArrayBuffer) => Promise<ArrayBuffer>;
  decodeBlob: (data: ArrayBuffer) => Promise<ArrayBuffer>;
  encodeMeta: (meta: Meta) => Promise<string>;
  decodeMeta: (meta: string) => Promise<Meta>;
  /** Text only this vault's devices can read, such as a shared folder's passphrase; as it is when not encrypted. */
  seal: (text: string) => Promise<string>;
  unseal: (sealed: string) => Promise<string>;
}

export const hex = (data: ArrayBuffer) =>
  Array.from(new Uint8Array(data), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");

/** Without end-to-end encryption: paths and metadata as they are, blob IDs are SHA-256 of the content. */
export const plainCodec: Codec = {
  pathId: (path) => Promise.resolve(path),
  blobId: async (data) => hex(await crypto.subtle.digest("SHA-256", data)),
  encodeBlob: (data) => Promise.resolve(data),
  decodeBlob: (data) => Promise.resolve(data),
  encodeMeta: (meta) => Promise.resolve(meta).then((m) => JSON.stringify(m)),
  // SAFETY: metadata is only ever written by encodeMeta, as a Meta.
  decodeMeta: (meta) =>
    Promise.resolve(meta).then((m) => JSON.parse(m) as Meta),
  seal: (text) => Promise.resolve(text),
  unseal: (sealed) => Promise.resolve(sealed),
};
