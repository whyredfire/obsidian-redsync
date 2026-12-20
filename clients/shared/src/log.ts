/** Marks a path in a log message, so that a log leaving the device can replace it with a code. */
export const named = (path: string) => `\u2068${path}\u2069`;

/** The message as shown on this device: marks removed. */
export const plain = (message: string) =>
  message.replaceAll(/[\u2068\u2069]/gu, "");

const FNV_PRIME = 0x01_00_01_93;

/* oxlint-disable no-bitwise, unicorn/prefer-code-point -- FNV-1a over UTF-16 code units; codes must stay identical across versions and devices */
const hash = (text: string) => {
  let a = 0x81_1c_9d_c5;
  let b = 0x05_0c_5d_1f;

  for (let i = 0; i < text.length; i += 1) {
    a = Math.imul(a ^ text.charCodeAt(i), FNV_PRIME);
    b = Math.imul(b ^ text.charCodeAt(i), FNV_PRIME);
  }

  return (
    (a >>> 0).toString(16).padStart(8, "0") +
    (b >>> 0).toString(16).padStart(8, "0").slice(0, 4)
  );
};
/* oxlint-enable no-bitwise, unicorn/prefer-code-point */

const code = (name: string, salt: string) => {
  const folder = name.endsWith("/");
  const base = name.slice(name.lastIndexOf("/", name.length - 2) + 1);
  const dot = base.lastIndexOf(".");
  const extension = folder || dot <= 0 ? "" : base.slice(dot);

  return `[${hash(salt + name)}${extension}${folder ? "/" : ""}]`;
};

const PREFIX_LENGTH = 3;

/**
 * Returns a function that takes personal data out of a log line before it leaves the device (the detailed log file,
 * the debug report): every path in the vault and every file name becomes a code, and each of `hidden` (the
 * server's address, the vault's folder on disk) becomes "<hidden>". A path keeps its code for as long as `salt`
 * does, and its extension stays readable.
 */
export const redactor = (
  paths: Iterable<string>,
  salt: string,
  hidden: string[]
) => {
  const namesByPrefixLongestFirst = new Map<string, string[]>();

  const add = (name: string) => {
    if (name.length < PREFIX_LENGTH) {
      return;
    }

    const prefix = name.slice(0, PREFIX_LENGTH);
    const list = namesByPrefixLongestFirst.get(prefix) ?? [];

    if (!list.includes(name)) {
      list.push(name);
    }

    namesByPrefixLongestFirst.set(prefix, list);
  };

  for (const path of paths) {
    add(path);

    if (!path.endsWith("/")) {
      add(path.slice(path.lastIndexOf("/") + 1));
    }
  }

  for (const list of namesByPrefixLongestFirst.values()) {
    list.sort((a, b) => b.length - a.length);
  }

  const secrets = hidden.filter((text) => text.length > 0);

  return (line: string) => {
    let text = line.replaceAll(
      /\u2068(?<path>[^\u2069]*)\u2069/gu,
      (_, path: string) => code(path, salt)
    );

    for (const secret of secrets) {
      text = text.split(secret).join("<hidden>");
    }

    let out = "";

    for (let i = 0; i < text.length;) {
      const name = namesByPrefixLongestFirst
        .get(text.slice(i, i + PREFIX_LENGTH))
        ?.find((candidate) => text.startsWith(candidate, i));

      if (name) {
        out += code(name, salt);
        i += name.length;
      } else {
        out += text[i];
        i += 1;
      }
    }

    return out;
  };
};
