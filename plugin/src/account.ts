export const PROTOCOL_VERSION = 3;

export interface Account {
  serverUrl: string;
  vaultId: string;
  deviceId: string;
  token: string;
  /** This plug-in's version, which the server checks against the versions it supports. */
  plugin: string;
  /** This device keeps shared folders out of the vault's synchronisation (docs/shared-folders.md). */
  shares?: boolean;
}
