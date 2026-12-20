import type { Codec, Meta } from "./codec";

const ITERATIONS = 600_000;
const KEY_CHECK = "red-sync key check";
const NONCE_LENGTH = 12;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// oxlint-disable-next-line unicorn/custom-error-definition -- exported name used by callers; renaming it would break their imports
export class WrongPassphrase extends Error {
  // oxlint-disable-next-line unicorn/custom-error-definition -- setting `name` would change how the error prints in logs
  constructor() {
    super("The passphrase is wrong.");
  }
}

const fromBase64 = (text: string) =>
  Uint8Array.from(atob(text), (c) => c.codePointAt(0) ?? 0);

const toBase64 = (data: ArrayBuffer | Uint8Array) => {
  let binary = "";

  for (const byte of new Uint8Array(data)) {
    binary += String.fromCodePoint(byte);
  }

  return btoa(binary);
};

const toBase64Url = (data: ArrayBuffer) =>
  toBase64(data)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/[=]+$/u, "");

const fromBase64Url = (text: string) =>
  fromBase64(
    text.replaceAll("-", "+").replaceAll("_", "/") +
      "=".repeat((4 - (text.length % 4)) % 4)
  );

// WARNING: server/src/export.rs reads this layout (nonce, then AES-GCM ciphertext and tag); keep them identical.
const seal = async (key: CryptoKey, data: BufferSource) => {
  const iv = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));

  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data)
  );

  const out = new Uint8Array(NONCE_LENGTH + sealed.length);
  out.set(iv);
  out.set(sealed, NONCE_LENGTH);

  return out.buffer;
};

const open = (key: CryptoKey, data: ArrayBuffer | Uint8Array) => {
  const bytes = new Uint8Array(data);

  return crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.slice(0, NONCE_LENGTH) },
    key,
    bytes.slice(NONCE_LENGTH)
  );
};

const hmac = async (key: CryptoKey, data: BufferSource) =>
  toBase64Url(await crypto.subtle.sign("HMAC", key, data));

const deriveKeys = async (passphrase: string, salt: BufferSource) => {
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(passphrase.normalize("NFC")),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations: ITERATIONS,
    },
    material,
    256
  );

  const master = await crypto.subtle.importKey("raw", bits, "HKDF", false, [
    "deriveKey",
  ]);

  const derive = (
    info: string,
    algorithm: HmacKeyGenParams | AesKeyGenParams,
    usages: KeyUsage[]
  ) =>
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(0),
        info: encoder.encode(info),
      },
      master,
      algorithm,
      false,
      usages
    );

  return {
    path: await derive(
      "red-sync path",
      { name: "HMAC", hash: "SHA-256", length: 256 },
      ["sign"]
    ),
    content: await derive(
      "red-sync content",
      { name: "HMAC", hash: "SHA-256", length: 256 },
      ["sign"]
    ),
    encrypt: await derive(
      "red-sync encrypt",
      { name: "AES-GCM", length: 256 },
      ["encrypt", "decrypt"]
    ),
  };
};

/** For a new encrypted vault: a random salt, and a value that tells devices whether a passphrase is right. */
export const newVaultKeys = async (passphrase: string) => {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keys = await deriveKeys(passphrase, salt);

  return {
    kdfSalt: toBase64(salt),
    keyCheck: toBase64(await seal(keys.encrypt, encoder.encode(KEY_CHECK))),
  };
};

/**
 * End-to-end encryption. Path IDs and blob IDs are HMACs (the server cannot confirm guesses), content and
 * metadata are AES-256-GCM with a random nonce. Throws WrongPassphrase when `keyCheck` does not open.
 */
export const encryptedCodec = async (
  passphrase: string,
  kdfSalt: string,
  keyCheck: string
) => {
  const keys = await deriveKeys(passphrase, fromBase64(kdfSalt));

  try {
    if (
      decoder.decode(await open(keys.encrypt, fromBase64(keyCheck))) !==
      KEY_CHECK
    ) {
      throw new WrongPassphrase();
    }
  } catch {
    throw new WrongPassphrase();
  }

  const codec: Codec = {
    pathId: (path) => hmac(keys.path, encoder.encode(path)),
    blobId: (data) => hmac(keys.content, data),
    encodeBlob: (data) => seal(keys.encrypt, data),
    decodeBlob: (data) => open(keys.encrypt, data),
    encodeMeta: async (meta) =>
      toBase64(await seal(keys.encrypt, encoder.encode(JSON.stringify(meta)))),
    decodeMeta: async (meta) =>
      // SAFETY: metadata is only ever written by encodeMeta, as a Meta.
      JSON.parse(
        decoder.decode(await open(keys.encrypt, fromBase64(meta)))
      ) as Meta,
    // WARNING: server/src/export.rs opens a shared folder's seal as it opens metadata; keep the two the same.
    seal: async (text) =>
      toBase64(await seal(keys.encrypt, encoder.encode(text))),
    unseal: async (sealed) =>
      decoder.decode(await open(keys.encrypt, fromBase64(sealed))),
  };

  return codec;
};

/** For a setup link: a random one-time key, and `text` sealed with it (both base64url). */
export const sealForLink = async (text: string) => {
  const raw = crypto.getRandomValues(new Uint8Array(32));

  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "encrypt",
  ]);

  return {
    key: toBase64Url(raw.buffer),
    sealed: toBase64Url(await seal(key, encoder.encode(text))),
  };
};

/** Opens what sealForLink sealed; throws when the key does not fit. */
export const openFromLink = async (key: string, sealed: string) => {
  const imported = await crypto.subtle.importKey(
    "raw",
    fromBase64Url(key),
    "AES-GCM",
    false,
    ["decrypt"]
  );

  return decoder.decode(await open(imported, fromBase64Url(sealed)));
};
