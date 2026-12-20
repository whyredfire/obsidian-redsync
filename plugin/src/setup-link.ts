export interface SetupLink {
  server: string;
  vault: string;
  code: string;
  /** Opens the passphrase the inviting device left on the server for this code. */
  key?: string;
}

/** The obsidian://red-sync link that sets up another device; the key is left out when there is none. */
export const setupLink = ({ server, vault, code, key }: SetupLink) => {
  const params = new URLSearchParams({ server, vault, code });

  if (key) {
    params.set("key", key);
  }

  return `obsidian://red-sync?${params}`;
};

/** A link for a Linux device to join several shared folders at once (cli/src/main.ts reads it). */
export const sharesLink = (
  server: string,
  shares: { vault: string; code: string; key?: string; name: string }[]
) => {
  // WARNING: base64 of the UTF-8 bytes, as btoa refuses folder names outside Latin-1
  const encoded = btoa(
    String.fromCodePoint(...new TextEncoder().encode(JSON.stringify(shares)))
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/[=]+$/u, "");

  return `obsidian://red-sync?${new URLSearchParams({ server, shares: encoded })}`;
};

/** The setup link in `text`, or null when it is not a complete one. */
export const parseSetupLink = (text: string) => {
  try {
    const url = new URL(text.trim());
    const server = url.searchParams.get("server");
    const vault = url.searchParams.get("vault");
    const code = url.searchParams.get("code");
    const key = url.searchParams.get("key");

    if (!server || !vault || !code) {
      return null;
    }

    const link: SetupLink = { server, vault, code };

    if (key) {
      link.key = key;
    }

    return link;
  } catch {
    return null;
  }
};
