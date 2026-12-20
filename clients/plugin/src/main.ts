import { plainCodec } from "@redsync/shared/codec";
import type { Codec } from "@redsync/shared/codec";
import {
  call,
  PROTOCOL_VERSION,
  ServerError,
} from "@redsync/shared/connection";
import type { Account } from "@redsync/shared/connection";
import {
  encryptedCodec,
  newVaultKeys,
  sealForLink,
} from "@redsync/shared/crypto";
import { SyncEngine } from "@redsync/shared/engine";
import type { EngineHooks, Status } from "@redsync/shared/engine";
import { plain, redactor } from "@redsync/shared/log";
import type { Enrolment } from "@redsync/shared/protocol/Enrolment";
import type { Joined } from "@redsync/shared/protocol/Joined";
import type { Share } from "@redsync/shared/protocol/Share";
import {
  apiVersion,
  FileSystemAdapter,
  Platform,
  Plugin,
  TFile,
  TFolder,
} from "obsidian";
import type { TAbstractFile } from "obsidian";

import { HistoryModal } from "./history";
import { notify } from "./notify";
import { RedSyncSettingTab } from "./settings";
import {
  AddDeviceModal,
  LinkModal,
  parseSetupLink,
  setupLink,
  sharesLink,
  SetupModal,
} from "./setup";
import {
  cannotShare,
  inside,
  movedTo,
  newSharePassphrase,
  openSeal,
  ownedByVault,
  scopedCodec,
  sealOf,
} from "./shares";
import type { KnownShare } from "./shares";
import { LocalState } from "./state";
import { statusText } from "./status-text";

export { statusText } from "./status-text";

/** Device-local settings, kept in Obsidian's per-vault local storage rather than in the vault. */
export interface DeviceSettings {
  serverUrl: string;
  vaultId: string;
  vaultName: string;
  deviceId: string;
  deviceName: string;
  encrypted: boolean;
  kdfSalt: string | null;
  keyCheck: string | null;
  paused?: boolean;
  silenced?: boolean;
  /** 'Detailed log': record every change and upload. */
  debug?: boolean;
}

const SETTINGS_KEY = "red-sync-settings";
const SHARES_KEY = "red-sync-shares";
const LOG_SEED_KEY = "red-sync-log-seed";
const LOG_LINES = 500;
const LOG_FILE_MAX_BYTES = 4 * 1024 * 1024;
const LOG_FLUSH_MS = 2000;
const REPORT_LINES = 100;
const SHARE_NOTICE_MS = 10_000;

const shareSecret = (id: string) => `red-sync-${id}-token`;

const moveShareState = async (id: string, from: string, to: string) => {
  const state = await LocalState.open(`red-sync-${id}`);

  // oxlint-disable-next-line unicorn/no-useless-spread -- iterates a copy, as the loop adds and removes entries of the map
  for (const [path, entry] of [...state.files]) {
    const moved = movedTo(path.replace(/\/$/u, ""), from, to);

    if (moved === null) {
      continue;
    }

    // oxlint-disable-next-line no-await-in-loop -- each entry is written before its old path is removed, one at a time, as the sync state requires
    await state.set(path.endsWith("/") ? `${moved}/` : moved, entry);
    // oxlint-disable-next-line no-await-in-loop -- see above
    await state.remove(path);
  }

  state.close();
};

const platformName = () => {
  if (Platform.isIosApp) {
    return "iOS";
  }

  if (Platform.isAndroidApp) {
    return "Android";
  }

  if (Platform.isMacOS) {
    return "macOS";
  }

  return Platform.isWin ? "Windows" : "Linux";
};

export default class RedSyncPlugin extends Plugin {
  /** The vault's engine; each shared folder has one of its own in `shareEngines`. */
  engine?: SyncEngine;
  readonly shareEngines = new Map<string, SyncEngine>();
  /** The vault's shared folders, with their passphrases (opened from their seals, never stored). */
  shares: KnownShare[] = [];
  status: Status = { state: "stopped", reason: "Not set up." };
  private statuses = new Map<string, Status>();
  private vaultCodec?: Codec;
  private refreshing: Promise<void> = Promise.resolve();
  readonly logLines: string[] = [];
  private statusEl?: HTMLElement;
  private markedLines: string[] = [];
  private fileLines: string[] = [];
  private fileTimer?: number;
  private fileWrites: Promise<void> = Promise.resolve();
  private settingTab?: RedSyncSettingTab;

  onload() {
    this.statusEl = this.addStatusBarItem();
    this.settingTab = new RedSyncSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);
    this.addCommand({
      id: "set-up",
      name: "Set up sync",
      callback: () => this.openSetup(),
    });
    this.addCommand({
      id: "add-device",
      name: "Add a device",
      checkCallback: (checking) => {
        if (!this.deviceSettings) {
          return false;
        }

        if (!checking) {
          new AddDeviceModal(this.app, this).open();
        }

        return true;
      },
    });
    this.addCommand({
      id: "show-history",
      name: "Show this file's history",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();

        if (!file || !this.engine) {
          return false;
        }

        if (!checking) {
          new HistoryModal(this.app, this, file.path).open();
        }

        return true;
      },
    });
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (file instanceof TFolder && this.engine) {
          const shared = this.shares.find((share) => share.path === file.path);
          menu.addItem((item) =>
            item
              .setTitle(
                shared ? "Link for a Linux device" : "Share with a Linux device"
              )
              .setIcon("share-2")
              .onClick(() => {
                void this.shareAndLink([file.path]);
              })
          );

          return;
        }

        if (!(file instanceof TFile) || !this.engine) {
          return;
        }

        menu.addItem((item) =>
          item
            .setTitle("Red Sync history")
            .setIcon("history")
            .onClick(() => new HistoryModal(this.app, this, file.path).open())
        );
      })
    );
    this.registerEvent(
      this.app.workspace.on("files-menu", (menu, files) => {
        const folders = files.filter(
          (file): file is TFolder => file instanceof TFolder
        );

        if (
          !this.engine ||
          folders.length < 2 ||
          folders.length !== files.length
        ) {
          return;
        }

        menu.addItem((item) =>
          item
            .setTitle("Share with a Linux device")
            .setIcon("share-2")
            .onClick(() => {
              void this.shareAndLink(folders.map((folder) => folder.path));
            })
        );
      })
    );
    this.registerObsidianProtocolHandler("red-sync", (params) =>
      this.openLink(params)
    );
    this.app.workspace.onLayoutReady(() => {
      // WARNING: registered only once the layout is ready, or start-up reports every file of the vault as created
      const changed = (
        file: Parameters<SyncEngine["onLocalChange"]>[0],
        oldPath?: string
      ) => {
        for (const engine of this.engines()) {
          engine.onLocalChange(file, oldPath);
        }
      };

      this.registerEvent(this.app.vault.on("create", (file) => changed(file)));
      this.registerEvent(this.app.vault.on("modify", (file) => changed(file)));
      this.registerEvent(this.app.vault.on("delete", (file) => changed(file)));
      this.registerEvent(
        this.app.vault.on("rename", (file, oldPath) => {
          this.followRename(file, oldPath);
          changed(file, oldPath);
        })
      );
      this.registerEvent(
        this.app.workspace.on("editor-change", (_editor, info) => {
          if (info.file) {
            this.engineFor(info.file.path)?.onEditorChange(info.file.path);
          }
        })
      );
      this.registerDomEvent(window, "online", () => this.wakeEngines());
      this.registerDomEvent(document, "visibilitychange", () => {
        if (document.visibilityState === "visible") {
          this.wakeEngines();
        } else {
          // WARNING: phones end a hidden app without unloading the plug-in, so the log is written now
          void this.flushLog();
        }
      });
      void this.startSync();
    });
  }

  onunload() {
    this.stopEngines();
    void this.flushLog();
  }

  private wakeEngines() {
    for (const engine of this.engines()) {
      engine.wake();
    }
  }

  /** A scanned QR code or opened setup link: joins the vault straight away. */
  openLink(params: Record<string, string>) {
    if (params.shares) {
      notify(
        "Red Sync: this link is for the Linux client: redsync join '<link>' <folder>."
      );

      return;
    }

    const link = parseSetupLink(
      `obsidian://red-sync?${new URLSearchParams(params)}`
    );

    if (link) {
      this.openSetup(link);
    } else {
      notify(
        "Red Sync: this setup link is incomplete. Create a new one with 'Add a device'."
      );
    }
  }

  private openSetup(link?: ReturnType<typeof parseSetupLink>) {
    if (this.deviceSettings) {
      notify(
        "Red Sync: this vault already synchronises. Disconnect it in Red Sync's settings first."
      );

      return;
    }

    new SetupModal(this.app, this, link ?? undefined).open();
  }

  get deviceSettings() {
    return (
      // SAFETY: only this plug-in writes SETTINGS_KEY, always a DeviceSettings or null
      (this.app.loadLocalStorage(SETTINGS_KEY) as DeviceSettings | null) ?? null
    );
  }

  saveDeviceSettings(changes: Partial<DeviceSettings>) {
    const current = this.deviceSettings;

    if (current) {
      this.app.saveLocalStorage(SETTINGS_KEY, { ...current, ...changes });
    }
  }

  private secret(name: "token" | "passphrase") {
    return `red-sync-${this.deviceSettings?.vaultId}-${name}`;
  }

  token() {
    return this.deviceSettings
      ? this.app.secretStorage.getSecret(this.secret("token"))
      : null;
  }

  passphrase() {
    return this.deviceSettings
      ? this.app.secretStorage.getSecret(this.secret("passphrase"))
      : null;
  }

  /** Connects this vault to a server vault; called by setup. */
  async connect(
    serverUrl: string,
    joined: Joined,
    deviceName: string,
    passphrase?: string
  ) {
    const { vault } = joined;
    this.app.saveLocalStorage(SETTINGS_KEY, {
      serverUrl,
      vaultId: vault.id,
      vaultName: vault.name,
      deviceId: joined.deviceId,
      deviceName,
      encrypted: vault.encrypted,
      kdfSalt: vault.kdfSalt,
      keyCheck: vault.keyCheck,
    } satisfies DeviceSettings);
    this.app.secretStorage.setSecret(this.secret("token"), joined.token);
    this.app.secretStorage.setSecret(
      this.secret("passphrase"),
      passphrase ?? ""
    );
    this.settingTab?.update();
    await this.startSync();
  }

  /** Forgets the server on this device (and tells the server, when it can be reached). The notes stay. */
  async disconnect(revoke = true) {
    const settings = this.deviceSettings;
    const token = this.token();
    // WARNING: written before the engines stop, while the names and addresses to hide are still known
    await this.flushLog();
    this.stopEngines();

    if (!settings) {
      return;
    }

    if (revoke && token) {
      await call(
        settings.serverUrl,
        "DELETE",
        `/vaults/${settings.vaultId}/devices/${settings.deviceId}`,
        { token }
        // oxlint-disable-next-line no-empty-function -- the device forgets the server even when the server cannot be told
      ).catch(() => {});
    }

    for (const share of this.shares) {
      this.forgetShare(share.record.id);
    }

    this.shares = [];
    this.app.saveLocalStorage(SHARES_KEY, null);
    this.app.secretStorage.setSecret(this.secret("token"), "");
    this.app.secretStorage.setSecret(this.secret("passphrase"), "");
    this.app.saveLocalStorage(SETTINGS_KEY, null);
    indexedDB.deleteDatabase(`red-sync-${settings.vaultId}`);
    this.setStatus({ state: "stopped", reason: "Not set up." });
    this.settingTab?.update();
  }

  private setUp() {
    const settings = this.deviceSettings;
    const token = this.token();

    if (!settings || !token) {
      throw new Error("Set up sync first.");
    }

    return { settings, token };
  }

  async revokeDevice(deviceId: string) {
    const { settings, token } = this.setUp();
    await call(
      settings.serverUrl,
      "DELETE",
      `/vaults/${settings.vaultId}/devices/${deviceId}`,
      { token }
    );
  }

  async renameDevice(name: string) {
    const { settings, token } = this.setUp();
    await call(
      settings.serverUrl,
      "PATCH",
      `/vaults/${settings.vaultId}/devices/${settings.deviceId}`,
      {
        token,
        json: { name },
      }
    );
    this.saveDeviceSettings({ deviceName: name });
  }

  async startSync() {
    this.stopEngines();
    const settings = this.deviceSettings;
    const token = this.token();

    if (!settings || !token) {
      return this.setStatus({ state: "stopped", reason: "Not set up." });
    }

    if (settings.paused) {
      return this.setStatus({ state: "stopped", reason: "Paused." });
    }

    let codec: Codec = plainCodec;

    if (settings.encrypted) {
      try {
        const { kdfSalt, keyCheck } = settings;

        if (kdfSalt === null || keyCheck === null) {
          throw new Error("No key for the encrypted vault.");
        }

        codec = await encryptedCodec(
          this.passphrase() ?? "",
          kdfSalt,
          keyCheck
        );
      } catch {
        return this.setStatus({
          state: "stopped",
          reason:
            "The passphrase is missing. Disconnect and set up sync again.",
        });
      }
    }

    this.vaultCodec = codec;
    this.shares = await this.cachedShares(codec);

    const account: Account = {
      serverUrl: settings.serverUrl,
      vaultId: settings.vaultId,
      deviceId: settings.deviceId,
      token,
      plugin: this.manifest.version,
      shares: true,
    };

    const state = await LocalState.open(`red-sync-${settings.vaultId}`);
    this.engine = new SyncEngine(
      this.app,
      account,
      state,
      codec,
      this.hooks(settings.vaultId, {
        revoked: () => {
          this.notice(
            "Red Sync: this device was disconnected from the server. Set up sync again to reconnect it."
          );
          void this.disconnect(false);
        },
        sharesChanged: () => {
          void this.refreshShares();
        },
      }),
      (path) =>
        ownedByVault(
          path,
          this.shares.map((share) => share.path)
        )
    );
    this.engine.start();

    for (const share of this.shares) {
      // oxlint-disable-next-line no-await-in-loop -- each share opens its own sync state; started one at a time, as before
      await this.startShare(share);
    }

    if (settings.debug) {
      this.log(this.about());
    }

    void this.refreshShares();
  }

  private hooks(
    id: string,
    own: Pick<EngineHooks, "revoked" | "sharesChanged">
  ) {
    return {
      log: (message) => this.log(message),
      debug: (message) => {
        if (this.deviceSettings?.debug) {
          this.log(message);
        }
      },
      notice: (message) => this.notice(message),
      status: (status) => {
        const before = this.statuses.get(id)?.state;
        this.statuses.set(id, status);
        this.showStatuses();

        const vaultReconnected =
          id === this.deviceSettings?.vaultId &&
          before === "offline" &&
          (status.state === "synced" || status.state === "syncing");

        if (vaultReconnected) {
          void this.refreshShares();
        }
      },
      ...own,
    } satisfies EngineHooks;
  }

  private stopEngines() {
    this.engine?.stop();
    this.engine = undefined;

    for (const engine of this.shareEngines.values()) {
      engine.stop();
    }

    this.shareEngines.clear();
    this.statuses.clear();
  }

  /** The vault's engine and one per shared folder. */
  engines() {
    return [
      ...(this.engine ? [this.engine] : []),
      ...this.shareEngines.values(),
    ];
  }

  /** The engine that synchronises `path`. */
  engineFor(path: string) {
    const share = this.shares.find((known) => inside(path, known.path));

    return share ? this.shareEngines.get(share.record.id) : this.engine;
  }

  private async cachedShares(codec: Codec) {
    const cached =
      // SAFETY: only this plug-in writes SHARES_KEY, always from saveShares or null
      (this.app.loadLocalStorage(SHARES_KEY) as
        | Omit<KnownShare, "passphrase">[]
        | null) ?? [];

    const shares: KnownShare[] = [];

    for (const share of cached) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- seals are opened one at a time, keeping the shares and log lines in the cached order
        const { passphrase } = await openSeal(codec, share.record.seal);
        shares.push({ ...share, passphrase });
      } catch (error) {
        // WARNING: still kept out of the vault's engine by its path, even when its seal cannot be opened
        this.log(
          `The shared folder at ${share.path} cannot be opened (${String(error)}).`
        );
        shares.push({ ...share, passphrase: null, deviceId: undefined });
      }
    }

    return shares;
  }

  private saveShares() {
    this.app.saveLocalStorage(
      SHARES_KEY,
      this.shares.map(({ passphrase: _, moving: __, ...share }) => share)
    );
  }

  private async startShare(share: KnownShare) {
    const settings = this.deviceSettings;

    const token = this.app.secretStorage.getSecret(
      shareSecret(share.record.id)
    );

    if (
      !settings ||
      !token ||
      !share.deviceId ||
      share.moving ||
      this.shareEngines.has(share.record.id)
    ) {
      return;
    }

    const { record } = share;
    let codec: Codec = plainCodec;

    if (record.encrypted) {
      try {
        const { kdfSalt, keyCheck } = record;

        if (kdfSalt === null || keyCheck === null) {
          throw new Error("No key for the encrypted share.");
        }

        codec = await encryptedCodec(share.passphrase ?? "", kdfSalt, keyCheck);
      } catch {
        this.log(
          `The shared folder at ${share.path} cannot be opened: its passphrase is missing.`
        );

        return;
      }
    }

    const account: Account = {
      serverUrl: settings.serverUrl,
      vaultId: record.id,
      deviceId: share.deviceId,
      token,
      plugin: this.manifest.version,
      shares: true,
    };

    const state = await LocalState.open(`red-sync-${record.id}`);

    const startedMeanwhile = this.shareEngines.has(record.id);
    const goneMeanwhile = !this.shares.includes(share);

    if (startedMeanwhile || goneMeanwhile) {
      return state.close();
    }

    const engine = new SyncEngine(
      this.app,
      account,
      state,
      scopedCodec(codec, () => share.path),
      this.hooks(record.id, {
        revoked: () => {
          void this.refreshShares();
        },
      }),
      (path) => inside(path, share.path)
    );

    this.shareEngines.set(record.id, engine);
    engine.start();
  }

  private stopShare(id: string) {
    this.shareEngines.get(id)?.stop();
    this.shareEngines.delete(id);
    this.statuses.delete(id);
    this.showStatuses();
  }

  private forgetShare(id: string) {
    this.stopShare(id);
    this.app.secretStorage.setSecret(shareSecret(id), "");
    indexedDB.deleteDatabase(`red-sync-${id}`);
  }

  /** Brings the shares in line with the server: joins new ones, follows renames, and lets go of stopped ones. */
  refreshShares() {
    this.refreshing = this.refreshSharesAfter(this.refreshing);

    return this.refreshing;
  }

  private async refreshSharesAfter(previous: Promise<void>) {
    try {
      await previous;
      await this.doRefreshShares();
    } catch (error) {
      const offlineUntilTheVaultReconnects =
        error instanceof ServerError && error.status === 0;

      if (offlineUntilTheVaultReconnects) {
        if (this.deviceSettings?.debug) {
          this.log(`Shared folders not updated: ${error.message}`);
        }

        return;
      }

      this.log(`Could not update the shared folders: ${String(error)}`);
    }
  }

  private async doRefreshShares() {
    const settings = this.deviceSettings;
    const token = this.token();
    const codec = this.vaultCodec;

    if (!settings || !token || !codec || settings.paused) {
      return;
    }

    const base = `/vaults/${settings.vaultId}/shares`;

    // WARNING: renames made here go to the server first, or its older path moves the folder back
    for (const share of this.shares.filter((known) => known.moved)) {
      // oxlint-disable-next-line no-await-in-loop -- each rename is sealed and sent in turn, before the list is fetched
      const seal = await sealOf(codec, {
        path: share.path,
        passphrase: share.passphrase,
      });

      // oxlint-disable-next-line no-await-in-loop -- see above
      await call(settings.serverUrl, "PATCH", `${base}/${share.record.id}`, {
        token,
        json: { seal },
      });
      share.record = { ...share.record, seal };
      share.moved = false;
    }

    const listed = await call<Share[]>(settings.serverUrl, "GET", base, {
      token,
    });

    let changed = false;

    for (const record of listed) {
      let share = this.shares.find((known) => known.record.id === record.id);

      if (!share) {
        // oxlint-disable-next-line no-await-in-loop -- shares are brought in line one at a time: each step changes this.shares and sync state
        const content = await openSeal(codec, record.seal);
        share = { record, path: content.path, passphrase: content.passphrase };
        this.shares.push(share);
        changed = true;
        this.log(`Shared folder ${content.path} added.`);
      } else if (share.record.seal !== record.seal) {
        // oxlint-disable-next-line no-await-in-loop -- one share at a time, as above
        const content = await openSeal(codec, record.seal);
        share.record = record;

        if (content.path !== share.path) {
          // oxlint-disable-next-line no-await-in-loop -- renames a folder and moves its sync state; must finish before the next share
          await this.moveShare(share, content.path);
        }

        changed = true;
      }

      if (
        !share.deviceId ||
        !this.app.secretStorage.getSecret(shareSecret(record.id))
      ) {
        // oxlint-disable-next-line no-await-in-loop -- one share at a time, as above
        const joined = await call<Joined>(
          settings.serverUrl,
          "POST",
          `/vaults/${record.id}/members`,
          { token }
        );

        this.app.secretStorage.setSecret(shareSecret(record.id), joined.token);
        share.deviceId = joined.deviceId;
        this.stopShare(record.id);
        changed = true;
      }

      // oxlint-disable-next-line no-await-in-loop -- one share at a time, as above
      await this.startShare(share);
    }

    for (const share of this.shares) {
      if (listed.some((record) => record.id === share.record.id)) {
        continue;
      }

      this.forgetShare(share.record.id);
      this.shares = this.shares.filter((known) => known !== share);
      changed = true;
      this.log(
        `Shared folder ${share.path} stopped; its notes are synchronised with the vault again.`
      );
      this.engine?.checkAll();
    }

    if (changed) {
      this.saveShares();
      this.settingTab?.update();
    }
  }

  private async moveShare(share: KnownShare, to: string) {
    const from = share.path;
    const folder = this.app.vault.getFolderByPath(from);

    if (folder && this.app.vault.getAbstractFileByPath(to)) {
      this.notice(
        `Red Sync: the shared folder ${from} was renamed to ${to} on another device, but ${to} is taken here, so it keeps its name on this device.`
      );

      return;
    }

    this.stopShare(share.record.id);
    share.path = to;

    if (folder) {
      const parent = to.includes("/") ? to.slice(0, to.lastIndexOf("/")) : "";

      if (parent && !this.app.vault.getFolderByPath(parent)) {
        await this.app.vault.createFolder(parent);
      }

      await this.app.vault.rename(folder, to);
      await moveShareState(share.record.id, from, to);
    } else {
      // WARNING: not here under either name, so its state is dropped and it downloads afresh; kept, it would take every file for deleted
      indexedDB.deleteDatabase(`red-sync-${share.record.id}`);
    }

    this.log(`Shared folder ${from} renamed to ${to} on another device.`);
  }

  private followRename(file: TAbstractFile, oldPath: string) {
    if (!(file instanceof TFolder)) {
      return;
    }

    for (const share of this.shares) {
      const to = movedTo(share.path, oldPath, file.path);

      if (to === null) {
        continue;
      }

      const from = share.path;
      // WARNING: stopped before the engines hear of the rename and started again only once its state has moved, or it takes every file for deleted
      this.stopShare(share.record.id);
      share.path = to;
      share.moved = true;
      share.moving = true;
      this.saveShares();
      this.refreshing = this.moveShareStateAfter(
        this.refreshing,
        share,
        from,
        to
      );
      void this.refreshShares();
    }
  }

  private async moveShareStateAfter(
    previous: Promise<void>,
    share: KnownShare,
    from: string,
    to: string
  ) {
    try {
      await previous;

      try {
        await moveShareState(share.record.id, from, to);
      } finally {
        share.moving = false;
      }

      await this.startShare(share);
    } catch (error) {
      this.log(`Could not move the shared folder's state: ${String(error)}`);
    }
  }

  /** Shares the folders that are not shared yet, then shows one link for all of them. */
  async shareAndLink(folders: string[]) {
    try {
      const shares: KnownShare[] = [];

      for (const folder of folders) {
        const known = this.shares.find((share) => share.path === folder);
        // oxlint-disable-next-line no-await-in-loop -- each share is added to this.shares before the next folder is checked against them
        shares.push(known ?? (await this.share(folder)));
      }

      new LinkModal(
        this.app,
        () => this.linkFor(shares),
        shares.map((share) => share.path)
      ).open();
    } catch (error) {
      notify(
        `Red Sync: ${error instanceof Error ? error.message : String(error)}`,
        SHARE_NOTICE_MS
      );
    }
  }

  private async share(folder: string) {
    const settings = this.deviceSettings;
    const token = this.token();
    const codec = this.vaultCodec;

    if (!settings || !token || !codec) {
      throw new Error("Set up sync first.");
    }

    const refusal = cannotShare(
      folder,
      this.shares.map((share) => share.path)
    );

    if (refusal) {
      throw new Error(refusal);
    }

    const passphrase = settings.encrypted ? newSharePassphrase() : null;

    const keys = passphrase
      ? await newVaultKeys(passphrase)
      : { kdfSalt: null, keyCheck: null };

    const seal = await sealOf(codec, { path: folder, passphrase });

    const joined = await call<Joined>(
      settings.serverUrl,
      "POST",
      `/vaults/${settings.vaultId}/shares`,
      {
        token,
        json: { encrypted: settings.encrypted, ...keys, seal },
      }
    ).catch((error) => {
      throw error instanceof ServerError && error.code === "outdated"
        ? new Error(error.message)
        : error;
    });

    const share: KnownShare = {
      record: {
        id: joined.vault.id,
        seal,
        encrypted: settings.encrypted,
        ...keys,
        createdAt: Date.now(),
      },
      path: folder,
      passphrase,
      deviceId: joined.deviceId,
    };

    this.app.secretStorage.setSecret(
      shareSecret(share.record.id),
      joined.token
    );
    this.shares.push(share);
    this.saveShares();
    await this.startShare(share);
    this.log(`Shared ${folder}.`);
    this.settingTab?.update();

    return share;
  }

  private async linkFor(shares: KnownShare[]) {
    const { settings } = this.setUp();
    const parts = [];

    for (const share of shares) {
      const engine = this.shareEngines.get(share.record.id);

      if (!engine) {
        throw new Error(
          `${share.path} is not connected yet. Try again in a moment.`
        );
      }

      const handover = share.record.encrypted
        ? // oxlint-disable-next-line no-await-in-loop -- one enrolment at a time, so the server's load stays as it was
          await sealForLink(share.passphrase ?? "")
        : undefined;

      // oxlint-disable-next-line no-await-in-loop -- see above
      const enrolment = await call<Enrolment>(
        settings.serverUrl,
        "POST",
        `/vaults/${share.record.id}/enrolments`,
        {
          token: engine.account.token,
          json: { sealed: handover?.sealed ?? null, limited: true },
        }
      );

      const name = share.path.slice(share.path.lastIndexOf("/") + 1);
      parts.push({
        vault: share.record.id,
        code: enrolment.code,
        key: handover?.key,
        name,
      });
    }

    return parts.length === 1
      ? setupLink({ server: settings.serverUrl, ...parts[0] })
      : sharesLink(settings.serverUrl, parts);
  }

  /** Stops sharing: every Linux device of the share is disconnected, and the folder is synchronised with the vault again. */
  async stopSharing(share: KnownShare) {
    const { settings, token } = this.setUp();
    await call(
      settings.serverUrl,
      "DELETE",
      `/vaults/${settings.vaultId}/shares/${share.record.id}`,
      { token }
    );
    await this.refreshShares();
  }

  notice(message: string) {
    this.log(message);

    if (!this.deviceSettings?.silenced) {
      notify(plain(message));
    }
  }

  log(message: string) {
    const line = `${new Date().toISOString()} ${message}`;
    this.logLines.push(plain(line));
    this.markedLines.push(line);

    if (this.logLines.length > LOG_LINES) {
      this.logLines.shift();
    }

    if (this.markedLines.length > LOG_LINES) {
      this.markedLines.shift();
    }

    if (!this.deviceSettings?.debug) {
      return;
    }

    console.debug(`[Red Sync] ${plain(message)}`);
    this.fileLines.push(line);
    this.fileTimer ??= window.setTimeout(() => {
      void this.flushLog();
    }, LOG_FLUSH_MS);
  }

  /** The detailed log file, in the configuration folder, which is not synchronised. */
  get logFile() {
    return `${this.app.vault.configDir}/red-sync-debug.log`;
  }

  /** Appends the lines logged since the last call to the log file. Failures are ignored: the log must never hold up sync. */
  flushLog() {
    window.clearTimeout(this.fileTimer);
    this.fileTimer = undefined;

    if (this.fileLines.length === 0) {
      return this.fileWrites;
    }

    const text = `${this.fileLines.splice(0).map(this.redactor()).join("\n")}\n`;
    const { adapter } = this.app.vault;
    const path = this.logFile;
    this.fileWrites = this.fileWrites
      .then(async () => {
        const stat = await adapter.stat(path);
        const size = stat?.size;

        if (size === undefined) {
          return adapter.write(path, text);
        }

        if (size < LOG_FILE_MAX_BYTES) {
          return adapter.append(path, text);
        }

        if (await adapter.exists(`${path}.old`)) {
          await adapter.remove(`${path}.old`);
        }

        await adapter.rename(path, `${path}.old`);

        return adapter.write(path, text);
      })
      // oxlint-disable-next-line no-empty-function -- failures are ignored: the log must never hold up sync
      .catch(() => {});

    return this.fileWrites;
  }

  /** Everything in the log file, older lines first. */
  async detailedLog() {
    await this.flushLog();
    const { adapter } = this.app.vault;

    const read = async (path: string) =>
      (await adapter.exists(path)) ? adapter.read(path) : "";

    return (await read(`${this.logFile}.old`)) + (await read(this.logFile));
  }

  private redactor() {
    const settings = this.deviceSettings;

    const paths = new Set(
      this.engines().flatMap((engine) => [...engine.paths()])
    );

    for (const file of this.app.vault.getAllLoadedFiles()) {
      if (file.path !== "/") {
        paths.add(file instanceof TFile ? file.path : `${file.path}/`);
      }
    }

    const { adapter } = this.app.vault;

    const hidden = [
      settings?.vaultId ?? "",
      adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "",
    ];

    // SAFETY: only this plug-in writes LOG_SEED_KEY, always a string
    let seed = this.app.loadLocalStorage(LOG_SEED_KEY) as string | null;

    if (!seed) {
      seed = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, "0")
      ).join("");
      this.app.saveLocalStorage(LOG_SEED_KEY, seed);
    }

    try {
      if (settings) {
        hidden.push(new URL(settings.serverUrl).host);
      }
    } catch {
      hidden.push(settings?.serverUrl ?? "");
    }

    // WARNING: the seed is this device's own and never logged or sent, so no log can confirm a guessed file name
    return redactor(paths, seed, hidden);
  }

  /** What is running where, without anything personal. */
  about() {
    const platform = platformName();

    const vault = this.deviceSettings?.encrypted
      ? "encrypted vault"
      : "unencrypted vault";

    return `Red Sync ${this.manifest.version}, protocol ${PROTOCOL_VERSION}, Obsidian ${apiVersion}, ${platform}, ${vault}, device ${this.deviceSettings?.deviceId}`;
  }

  debugReport() {
    const settings = this.deviceSettings;

    const switches = {
      paused: settings?.paused,
      silenced: settings?.silenced,
      debug: settings?.debug,
    };

    return [
      this.about(),
      `Status: ${statusText(this.status)}`,
      `Settings: ${JSON.stringify(switches)}`,
      "",
      ...this.markedLines.slice(-REPORT_LINES).map(this.redactor()),
    ].join("\n");
  }

  private setStatus(status: Status) {
    this.status = status;
    this.statusEl?.setText(statusText(status));
  }

  private showStatuses() {
    const vault = this.statuses.get(this.deviceSettings?.vaultId ?? "");

    if (!vault) {
      return;
    }

    if (vault.state === "stopped") {
      return this.setStatus(vault);
    }

    const all = [...this.statuses.values()];

    const pending = all.reduce(
      (sum, status) => sum + ("pending" in status ? status.pending : 0),
      0
    );

    const failing = all.find(
      (status) => status.state === "failing" || status.state === "stopped"
    );

    if (failing && "reason" in failing) {
      return this.setStatus({
        state: "failing",
        reason: failing.reason,
        pending,
      });
    }

    let state: "offline" | "syncing" | "synced" = "synced";

    if (all.some((status) => status.state === "syncing")) {
      state = "syncing";
    }

    if (all.some((status) => status.state === "offline")) {
      state = "offline";
    }

    this.setStatus({ state, pending });
  }
}
