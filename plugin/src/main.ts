import { apiVersion, FileSystemAdapter, Notice, Platform, Plugin, type TAbstractFile, TFile, TFolder } from "obsidian";
import { type Codec, plainCodec } from "./codec";
import { type Account, call, PROTOCOL_VERSION, ServerError } from "./connection";
import { encryptedCodec, newVaultKeys, sealForLink } from "./crypto";
import { type EngineHooks, type Status, SyncEngine } from "./engine";
import type { Enrolment } from "./protocol/Enrolment";
import type { Joined } from "./protocol/Joined";
import type { Share } from "./protocol/Share";
import { cannotShare, inside, type KnownShare, movedTo, newSharePassphrase, openSeal, ownedByVault, scopedCodec, sealOf } from "./shares";
import { HistoryModal } from "./history";
import { plain, redactor } from "./log";
import { RedSyncSettingTab } from "./settings";
import { AddDeviceModal, LinkModal, parseSetupLink, setupLink, sharesLink, SetupModal } from "./setup";
import { LocalState } from "./state";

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
/** The vault's shared folders as last fetched: what keeps them out of the vault's engine when starting offline. */
const SHARES_KEY = "red-sync-shares";
const LOG_SEED_KEY = "red-sync-log-seed";
const LOG_LINES = 500;
/** The detailed log file is started afresh beyond this, keeping one older file. */
const LOG_FILE_MAX = 4 << 20;

export default class RedSyncPlugin extends Plugin {
    /** The vault's engine; each shared folder has one of its own in `shareEngines`. */
    engine?: SyncEngine;
    readonly shareEngines = new Map<string, SyncEngine>();
    /** The vault's shared folders, with their passphrases (opened from their seals, never stored). */
    shares: KnownShare[] = [];
    status: Status = { state: "stopped", reason: "Not set up." };
    /** Each engine's last status, by vault ID: the status bar shows the worst. */
    private statuses = new Map<string, Status>();
    private vaultCodec?: Codec;
    private refreshing: Promise<void> = Promise.resolve();
    readonly logLines: string[] = [];
    private statusEl!: HTMLElement;
    /** The recent log with paths marked, for the debug report. */
    private markedLines: string[] = [];
    /** Lines for the detailed log file, written every few seconds. */
    private fileLines: string[] = [];
    private fileTimer?: number;
    private fileWrites: Promise<void> = Promise.resolve();
    private settingTab!: RedSyncSettingTab;

    async onload() {
        this.statusEl = this.addStatusBarItem();
        this.settingTab = new RedSyncSettingTab(this.app, this);
        this.addSettingTab(this.settingTab);
        this.addCommand({ id: "set-up", name: "Set up sync", callback: () => this.openSetup() });
        this.addCommand({
            id: "add-device",
            name: "Add a device",
            checkCallback: (checking) => {
                if (!this.deviceSettings) return false;
                if (!checking) new AddDeviceModal(this.app, this).open();
                return true;
            },
        });
        this.addCommand({
            id: "show-history",
            name: "Show this file's history",
            checkCallback: (checking) => {
                const file = this.app.workspace.getActiveFile();
                if (!file || !this.engine) return false;
                if (!checking) new HistoryModal(this.app, this, file.path).open();
                return true;
            },
        });
        this.registerEvent(
            this.app.workspace.on("file-menu", (menu, file) => {
                if (file instanceof TFolder && this.engine) {
                    const shared = this.shares.find((share) => share.path === file.path);
                    menu.addItem((item) =>
                        item
                            .setTitle(shared ? "Link for a Linux device" : "Share with a Linux device")
                            .setIcon("share-2")
                            .onClick(() => void this.shareAndLink([file.path])),
                    );
                    return;
                }
                if (!(file instanceof TFile) || !this.engine) return;
                menu.addItem((item) =>
                    item
                        .setTitle("Red Sync history")
                        .setIcon("history")
                        .onClick(() => new HistoryModal(this.app, this, file.path).open()),
                );
            }),
        );
        this.registerEvent(
            this.app.workspace.on("files-menu", (menu, files) => {
                const folders = files.filter((file): file is TFolder => file instanceof TFolder);
                if (!this.engine || folders.length < 2 || folders.length !== files.length) return;
                menu.addItem((item) =>
                    item
                        .setTitle("Share with a Linux device")
                        .setIcon("share-2")
                        .onClick(() => void this.shareAndLink(folders.map((folder) => folder.path))),
                );
            }),
        );
        // The QR code and setup link open obsidian://red-sync?server=…&vault=…&code=…
        this.registerObsidianProtocolHandler("red-sync", (params) => this.openLink(params));
        this.app.workspace.onLayoutReady(() => {
            // Registered after the vault has loaded, so start-up does not report every file as created.
            // Every engine is told; each acts only on the paths it owns.
            const changed = (file: Parameters<SyncEngine["onLocalChange"]>[0], oldPath?: string) => {
                for (const engine of this.engines()) engine.onLocalChange(file, oldPath);
            };
            this.registerEvent(this.app.vault.on("create", (file) => changed(file)));
            this.registerEvent(this.app.vault.on("modify", (file) => changed(file)));
            this.registerEvent(this.app.vault.on("delete", (file) => changed(file)));
            this.registerEvent(
                this.app.vault.on("rename", (file, oldPath) => {
                    this.followRename(file, oldPath);
                    changed(file, oldPath);
                }),
            );
            this.registerEvent(
                this.app.workspace.on("editor-change", (_editor, info) => {
                    if (info.file) this.engineFor(info.file.path)?.onEditorChange(info.file.path);
                }),
            );
            this.registerDomEvent(window, "online", () => this.engines().forEach((engine) => engine.wake()));
            this.registerDomEvent(document, "visibilitychange", () => {
                if (document.visibilityState === "visible") this.engines().forEach((engine) => engine.wake());
                // Phones end a hidden app without unloading the plug-in.
                else void this.flushLog();
            });
            void this.startSync();
        });
    }

    onunload() {
        this.stopEngines();
        void this.flushLog();
    }

    /** A scanned QR code or opened setup link: joins the vault straight away. */
    openLink(params: Record<string, string>) {
        if (params.shares) return void new Notice("Red Sync: this link is for the Linux client: redsync join '<link>' <folder>.");
        const link = parseSetupLink(`obsidian://red-sync?${new URLSearchParams(params)}`);
        if (link) this.openSetup(link);
        else new Notice("Red Sync: this setup link is incomplete. Create a new one with 'Add a device'.");
    }

    private openSetup(link?: ReturnType<typeof parseSetupLink>) {
        if (this.deviceSettings) {
            new Notice("Red Sync: this vault already synchronises. Disconnect it in Red Sync's settings first.");
            return;
        }
        new SetupModal(this.app, this, link ?? undefined).open();
    }

    get deviceSettings(): DeviceSettings | null {
        return (this.app.loadLocalStorage(SETTINGS_KEY) as DeviceSettings | null) ?? null;
    }

    saveDeviceSettings(changes: Partial<DeviceSettings>): void {
        const current = this.deviceSettings;
        if (current) this.app.saveLocalStorage(SETTINGS_KEY, { ...current, ...changes });
    }

    private secret(name: "token" | "passphrase"): string {
        return `red-sync-${this.deviceSettings?.vaultId}-${name}`;
    }

    token(): string | null {
        return this.deviceSettings ? this.app.secretStorage.getSecret(this.secret("token")) : null;
    }

    passphrase(): string | null {
        return this.deviceSettings ? this.app.secretStorage.getSecret(this.secret("passphrase")) : null;
    }

    /** Connects this vault to a server vault; called by setup. */
    async connect(serverUrl: string, joined: Joined, deviceName: string, passphrase?: string): Promise<void> {
        const vault = joined.vault;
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
        this.app.secretStorage.setSecret(this.secret("passphrase"), passphrase ?? "");
        this.settingTab.update();
        await this.startSync();
    }

    /** Forgets the server on this device (and tells the server, when it can be reached). The notes stay. */
    async disconnect(revoke = true): Promise<void> {
        const settings = this.deviceSettings;
        const token = this.token();
        // Written while the names and addresses to hide are still known.
        await this.flushLog();
        this.stopEngines();
        if (!settings) return;
        if (revoke && token) {
            await call(settings.serverUrl, "DELETE", `/vaults/${settings.vaultId}/devices/${settings.deviceId}`, { token }).catch(() => undefined);
        }
        // The server disconnects this device from the shared folders along with the vault.
        for (const share of this.shares) this.forgetShare(share.record.id);
        this.shares = [];
        this.app.saveLocalStorage(SHARES_KEY, null);
        this.app.secretStorage.setSecret(this.secret("token"), "");
        this.app.secretStorage.setSecret(this.secret("passphrase"), "");
        this.app.saveLocalStorage(SETTINGS_KEY, null);
        indexedDB.deleteDatabase(`red-sync-${settings.vaultId}`);
        this.setStatus({ state: "stopped", reason: "Not set up." });
        this.settingTab.update();
    }

    async revokeDevice(deviceId: string): Promise<void> {
        const settings = this.deviceSettings!;
        await call(settings.serverUrl, "DELETE", `/vaults/${settings.vaultId}/devices/${deviceId}`, { token: this.token()! });
    }

    async renameDevice(name: string): Promise<void> {
        const settings = this.deviceSettings!;
        await call(settings.serverUrl, "PATCH", `/vaults/${settings.vaultId}/devices/${settings.deviceId}`, {
            token: this.token()!,
            json: { name },
        });
        this.saveDeviceSettings({ deviceName: name });
    }

    async startSync(): Promise<void> {
        this.stopEngines();
        const settings = this.deviceSettings;
        const token = this.token();
        if (!settings || !token) return this.setStatus({ state: "stopped", reason: "Not set up." });
        if (settings.paused) return this.setStatus({ state: "stopped", reason: "Paused." });
        let codec: Codec = plainCodec;
        if (settings.encrypted) {
            try {
                codec = await encryptedCodec(this.passphrase() ?? "", settings.kdfSalt!, settings.keyCheck!);
            } catch {
                return this.setStatus({ state: "stopped", reason: "The passphrase is missing. Disconnect and set up sync again." });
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
                    this.notice("Red Sync: this device was disconnected from the server. Set up sync again to reconnect it.");
                    void this.disconnect(false);
                },
                sharesChanged: () => void this.refreshShares(),
            }),
            (path) => ownedByVault(path, this.shares.map((share) => share.path)),
        );
        this.engine.start();
        for (const share of this.shares) await this.startShare(share);
        if (settings.debug) this.log(this.about());
        void this.refreshShares();
    }

    /** What every engine reports to; `id` is its vault's, so the status bar can show the worst of them. */
    private hooks(id: string, own: Pick<EngineHooks, "revoked" | "sharesChanged">): EngineHooks {
        return {
            log: (message) => this.log(message),
            debug: (message) => {
                if (this.deviceSettings?.debug) this.log(message);
            },
            notice: (message) => this.notice(message),
            status: (status) => {
                const before = this.statuses.get(id)?.state;
                this.statuses.set(id, status);
                this.showStatuses();
                // The vault is reachable again: a share created or stopped meanwhile is found now, not at the next start.
                if (id === this.deviceSettings?.vaultId && before === "offline" && (status.state === "synced" || status.state === "syncing")) {
                    void this.refreshShares();
                }
            },
            ...own,
        };
    }

    private stopEngines(): void {
        this.engine?.stop();
        this.engine = undefined;
        for (const engine of this.shareEngines.values()) engine.stop();
        this.shareEngines.clear();
        this.statuses.clear();
    }

    /** The vault's engine and one per shared folder. */
    engines(): SyncEngine[] {
        return [...(this.engine ? [this.engine] : []), ...this.shareEngines.values()];
    }

    /** The engine that synchronises `path`. */
    engineFor(path: string): SyncEngine | undefined {
        const share = this.shares.find((known) => inside(path, known.path));
        return share ? this.shareEngines.get(share.record.id) : this.engine;
    }

    // Shared folders (docs/shared-folders.md).

    private shareSecret(id: string): string {
        return `red-sync-${id}-token`;
    }

    /** The shares this device knew of when it last could ask, so that starting offline still keeps them apart. */
    private async cachedShares(codec: Codec): Promise<KnownShare[]> {
        const cached = (this.app.loadLocalStorage(SHARES_KEY) as Omit<KnownShare, "passphrase">[] | null) ?? [];
        const shares: KnownShare[] = [];
        for (const share of cached) {
            try {
                shares.push({ ...share, passphrase: (await openSeal(codec, share.record.seal)).passphrase });
            } catch (error) {
                // Still kept out of the vault's engine: its path is known here even when its seal cannot be opened.
                this.log(`The shared folder at ${share.path} cannot be opened (${String(error)}).`);
                shares.push({ ...share, passphrase: null, deviceId: undefined });
            }
        }
        return shares;
    }

    private saveShares(): void {
        this.app.saveLocalStorage(
            SHARES_KEY,
            this.shares.map(({ passphrase: _, moving: __, ...share }) => share),
        );
    }

    private async startShare(share: KnownShare): Promise<void> {
        const settings = this.deviceSettings;
        const token = this.app.secretStorage.getSecret(this.shareSecret(share.record.id));
        if (!settings || !token || !share.deviceId || share.moving || this.shareEngines.has(share.record.id)) return;
        const { record } = share;
        let codec: Codec = plainCodec;
        if (record.encrypted) {
            try {
                codec = await encryptedCodec(share.passphrase ?? "", record.kdfSalt!, record.keyCheck!);
            } catch {
                this.log(`The shared folder at ${share.path} cannot be opened: its passphrase is missing.`);
                return;
            }
        }
        const account: Account = { serverUrl: settings.serverUrl, vaultId: record.id, deviceId: share.deviceId, token, plugin: this.manifest.version, shares: true };
        const state = await LocalState.open(`red-sync-${record.id}`);
        // Started meanwhile, or the share went away while its state was opening.
        if (this.shareEngines.has(record.id) || !this.shares.includes(share)) return state.close();
        const engine = new SyncEngine(
            this.app,
            account,
            state,
            scopedCodec(codec, () => share.path),
            // Disconnected from the share: it was stopped, or this device's member was replaced; the list says which.
            this.hooks(record.id, { revoked: () => void this.refreshShares() }),
            (path) => inside(path, share.path),
        );
        this.shareEngines.set(record.id, engine);
        engine.start();
    }

    private stopShare(id: string): void {
        this.shareEngines.get(id)?.stop();
        this.shareEngines.delete(id);
        this.statuses.delete(id);
        this.showStatuses();
    }

    /** Forgets a share on this device: its engine, state, and token. The folder's notes stay. */
    private forgetShare(id: string): void {
        this.stopShare(id);
        this.app.secretStorage.setSecret(this.shareSecret(id), "");
        indexedDB.deleteDatabase(`red-sync-${id}`);
    }

    /** Brings the shares in line with the server: joins new ones, follows renames, and lets go of stopped ones. */
    refreshShares(): Promise<void> {
        this.refreshing = this.refreshing
            .then(() => this.doRefreshShares())
            .catch((error) => {
                // Offline: tried again when the vault reconnects.
                if (error instanceof ServerError && error.status === 0) return void (this.deviceSettings?.debug && this.log(`Shared folders not updated: ${error.message}`));
                this.log(`Could not update the shared folders: ${String(error)}`);
            });
        return this.refreshing;
    }

    private async doRefreshShares(): Promise<void> {
        const settings = this.deviceSettings;
        const token = this.token();
        const codec = this.vaultCodec;
        if (!settings || !token || !codec || settings.paused) return;
        const base = `/vaults/${settings.vaultId}/shares`;
        // A rename made here first, so the server's older path does not move the folder back.
        for (const share of this.shares.filter((known) => known.moved)) {
            const seal = await sealOf(codec, { path: share.path, passphrase: share.passphrase });
            await call(settings.serverUrl, "PATCH", `${base}/${share.record.id}`, { token, json: { seal } });
            share.record = { ...share.record, seal };
            share.moved = false;
        }
        const listed = await call<Share[]>(settings.serverUrl, "GET", base, { token });
        let changed = false;
        for (const record of listed) {
            let share = this.shares.find((known) => known.record.id === record.id);
            if (!share) {
                const content = await openSeal(codec, record.seal);
                share = { record, path: content.path, passphrase: content.passphrase };
                this.shares.push(share);
                changed = true;
                this.log(`Shared folder ${content.path} added.`);
            } else if (share.record.seal !== record.seal) {
                const content = await openSeal(codec, record.seal);
                share.record = record;
                if (content.path !== share.path) await this.moveShare(share, content.path);
                changed = true;
            }
            if (!share.deviceId || !this.app.secretStorage.getSecret(this.shareSecret(record.id))) {
                const joined = await call<Joined>(settings.serverUrl, "POST", `/vaults/${record.id}/members`, { token });
                this.app.secretStorage.setSecret(this.shareSecret(record.id), joined.token);
                share.deviceId = joined.deviceId;
                this.stopShare(record.id);
                changed = true;
            }
            await this.startShare(share);
        }
        for (const share of [...this.shares]) {
            if (listed.some((record) => record.id === share.record.id)) continue;
            this.forgetShare(share.record.id);
            this.shares = this.shares.filter((known) => known !== share);
            changed = true;
            this.log(`Shared folder ${share.path} stopped; its notes are synchronised with the vault again.`);
            // The vault's engine owns the folder again; comparing finds what changed while it was shared.
            this.engine?.checkAll();
        }
        if (changed) {
            this.saveShares();
            this.settingTab.update();
        }
    }

    /**
     * The folder was renamed on another device: rename it here too. The share's state moves with it, so nothing is
     * uploaded again; paths on the server are relative to the folder.
     */
    private async moveShare(share: KnownShare, to: string): Promise<void> {
        const from = share.path;
        const folder = this.app.vault.getFolderByPath(from);
        if (folder && this.app.vault.getAbstractFileByPath(to)) {
            this.notice(`Red Sync: the shared folder ${from} was renamed to ${to} on another device, but ${to} is taken here, so it keeps its name on this device.`);
            return;
        }
        this.stopShare(share.record.id);
        share.path = to;
        if (folder) {
            const parent = to.includes("/") ? to.slice(0, to.lastIndexOf("/")) : "";
            if (parent && !this.app.vault.getFolderByPath(parent)) await this.app.vault.createFolder(parent);
            await this.app.vault.rename(folder, to);
            await this.moveShareState(share.record.id, from, to);
        } else {
            // Not here under either name: start afresh and download it, rather than take its files for deleted.
            indexedDB.deleteDatabase(`red-sync-${share.record.id}`);
        }
        this.log(`Shared folder ${from} renamed to ${to} on another device.`);
    }

    private async moveShareState(id: string, from: string, to: string): Promise<void> {
        const state = await LocalState.open(`red-sync-${id}`);
        for (const [path, entry] of [...state.files]) {
            const moved = movedTo(path.replace(/\/$/, ""), from, to);
            if (moved === null) continue;
            await state.set(path.endsWith("/") ? `${moved}/` : moved, entry);
            await state.remove(path);
        }
        state.close();
    }

    /** A folder renamed here: a shared folder in it (or the folder itself) moves with it, and the server is told. */
    private followRename(file: TAbstractFile, oldPath: string): void {
        if (!(file instanceof TFolder)) return;
        for (const share of this.shares) {
            const to = movedTo(share.path, oldPath, file.path);
            if (to === null) continue;
            const from = share.path;
            // Before the engines hear of the rename, so they see the folder where it is now. Its engine starts again only
            // once its state has moved too: started before, it would take every file for deleted.
            this.stopShare(share.record.id);
            share.path = to;
            share.moved = true;
            share.moving = true;
            this.saveShares();
            this.refreshing = this.refreshing
                .then(async () => {
                    try {
                        await this.moveShareState(share.record.id, from, to);
                    } finally {
                        share.moving = false;
                    }
                    await this.startShare(share);
                })
                .catch((error) => this.log(`Could not move the shared folder's state: ${String(error)}`));
            void this.refreshShares();
        }
    }

    /** Shares the folders that are not shared yet, then shows one link for all of them. */
    async shareAndLink(folders: string[]): Promise<void> {
        try {
            const shares: KnownShare[] = [];
            for (const folder of folders) shares.push(this.shares.find((share) => share.path === folder) ?? (await this.share(folder)));
            new LinkModal(this.app, () => this.linkFor(shares), shares.map((share) => share.path)).open();
        } catch (error) {
            new Notice(`Red Sync: ${error instanceof Error ? error.message : String(error)}`, 10_000);
        }
    }

    private async share(folder: string): Promise<KnownShare> {
        const settings = this.deviceSettings;
        const token = this.token();
        const codec = this.vaultCodec;
        if (!settings || !token || !codec) throw new Error("Set up sync first.");
        const refusal = cannotShare(folder, this.shares.map((share) => share.path));
        if (refusal) throw new Error(refusal);
        // A share is encrypted exactly when its vault is, with a passphrase of its own that only seals carry.
        const passphrase = settings.encrypted ? newSharePassphrase() : null;
        const keys = passphrase ? await newVaultKeys(passphrase) : { kdfSalt: null, keyCheck: null };
        const seal = await sealOf(codec, { path: folder, passphrase });
        const joined = await call<Joined>(settings.serverUrl, "POST", `/vaults/${settings.vaultId}/shares`, {
            token,
            json: { encrypted: settings.encrypted, ...keys, seal },
        }).catch((error) => {
            throw error instanceof ServerError && error.code === "outdated" ? new Error(error.message) : error;
        });
        const share: KnownShare = {
            record: { id: joined.vault.id, seal, encrypted: settings.encrypted, ...keys, createdAt: Date.now() },
            path: folder,
            passphrase,
            deviceId: joined.deviceId,
        };
        this.app.secretStorage.setSecret(this.shareSecret(share.record.id), joined.token);
        this.shares.push(share);
        this.saveShares();
        await this.startShare(share);
        this.log(`Shared ${folder}.`);
        this.settingTab.update();
        return share;
    }

    /** One setup link for a Linux device to join these shares; each part works once, within 15 minutes. */
    private async linkFor(shares: KnownShare[]): Promise<string> {
        const settings = this.deviceSettings!;
        const parts = [];
        for (const share of shares) {
            const engine = this.shareEngines.get(share.record.id);
            if (!engine) throw new Error(`${share.path} is not connected yet. Try again in a moment.`);
            const handover = share.record.encrypted ? await sealForLink(share.passphrase ?? "") : undefined;
            const enrolment = await call<Enrolment>(settings.serverUrl, "POST", `/vaults/${share.record.id}/enrolments`, {
                token: engine.account.token,
                json: { sealed: handover?.sealed ?? null, limited: true },
            });
            const name = share.path.slice(share.path.lastIndexOf("/") + 1);
            parts.push({ vault: share.record.id, code: enrolment.code, key: handover?.key, name });
        }
        return parts.length === 1 ? setupLink({ server: settings.serverUrl, ...parts[0] }) : sharesLink(settings.serverUrl, parts);
    }

    /** Stops sharing: every Linux device of the share is disconnected, and the folder is synchronised with the vault again. */
    async stopSharing(share: KnownShare): Promise<void> {
        const settings = this.deviceSettings!;
        await call(settings.serverUrl, "DELETE", `/vaults/${settings.vaultId}/shares/${share.record.id}`, { token: this.token()! });
        await this.refreshShares();
    }

    notice(message: string): void {
        this.log(message);
        if (!this.deviceSettings?.silenced) new Notice(plain(message));
    }

    log(message: string): void {
        const line = `${new Date().toISOString()} ${message}`;
        this.logLines.push(plain(line));
        this.markedLines.push(line);
        if (this.logLines.length > LOG_LINES) this.logLines.shift();
        if (this.markedLines.length > LOG_LINES) this.markedLines.shift();
        // The console stays quiet, and no file is written, unless 'Detailed log' is on.
        if (!this.deviceSettings?.debug) return;
        console.debug(`[Red Sync] ${plain(message)}`);
        this.fileLines.push(line);
        this.fileTimer ??= window.setTimeout(() => void this.flushLog(), 2000);
    }

    /** The detailed log file, in the configuration folder, which is not synchronised. */
    get logFile(): string {
        return `${this.app.vault.configDir}/red-sync-debug.log`;
    }

    /** Appends the lines logged since the last call to the log file. Failures are ignored: the log must never hold up sync. */
    flushLog(): Promise<void> {
        window.clearTimeout(this.fileTimer);
        this.fileTimer = undefined;
        if (this.fileLines.length === 0) return this.fileWrites;
        const text = `${this.fileLines.splice(0).map(this.redactor()).join("\n")}\n`;
        const adapter = this.app.vault.adapter;
        const path = this.logFile;
        this.fileWrites = this.fileWrites
            .then(async () => {
                const size = (await adapter.stat(path))?.size;
                if (size === undefined) return adapter.write(path, text);
                if (size < LOG_FILE_MAX) return adapter.append(path, text);
                if (await adapter.exists(`${path}.old`)) await adapter.remove(`${path}.old`);
                await adapter.rename(path, `${path}.old`);
                await adapter.write(path, text);
            })
            .catch(() => undefined);
        return this.fileWrites;
    }

    /** Everything in the log file, older lines first. */
    async detailedLog(): Promise<string> {
        await this.flushLog();
        const adapter = this.app.vault.adapter;
        const read = async (path: string) => ((await adapter.exists(path)) ? adapter.read(path) : "");
        return (await read(`${this.logFile}.old`)) + (await read(this.logFile));
    }

    /** Takes file names, the server's address, and the vault's folder out of log lines that leave the device. */
    private redactor(): (line: string) => string {
        const settings = this.deviceSettings;
        const paths = new Set(this.engines().flatMap((engine) => [...engine.paths()]));
        for (const file of this.app.vault.getAllLoadedFiles()) {
            if (file.path !== "/") paths.add(file instanceof TFile ? file.path : `${file.path}/`);
        }
        const adapter = this.app.vault.adapter;
        const hidden = [settings?.vaultId ?? "", adapter instanceof FileSystemAdapter ? adapter.getBasePath() : ""];
        let seed = this.app.loadLocalStorage(LOG_SEED_KEY) as string | null;
        if (!seed) {
            seed = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
            this.app.saveLocalStorage(LOG_SEED_KEY, seed);
        }
        try {
            if (settings) hidden.push(new URL(settings.serverUrl).host);
        } catch {
            hidden.push(settings?.serverUrl ?? "");
        }
        // A seed of this device's own, never logged or sent anywhere, so no log can confirm a guessed file name.
        return redactor(paths, seed, hidden);
    }

    /** What is running where, without anything personal. */
    about(): string {
        const platform = Platform.isIosApp ? "iOS" : Platform.isAndroidApp ? "Android" : Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : "Linux";
        const vault = this.deviceSettings?.encrypted ? "encrypted vault" : "unencrypted vault";
        return `Red Sync ${this.manifest.version}, protocol ${PROTOCOL_VERSION}, Obsidian ${apiVersion}, ${platform}, ${vault}, device ${this.deviceSettings?.deviceId}`;
    }

    debugReport(): string {
        const settings = this.deviceSettings;
        const switches = { paused: settings?.paused, silenced: settings?.silenced, debug: settings?.debug };
        return [
            this.about(),
            `Status: ${statusText(this.status)}`,
            `Settings: ${JSON.stringify(switches)}`,
            "",
            ...this.markedLines.slice(-100).map(this.redactor()),
        ].join("\n");
    }

    private setStatus(status: Status): void {
        this.status = status;
        this.statusEl.setText(statusText(status));
    }

    /** One status for every engine: the vault's when stopped, otherwise the worst, with what waits added up. */
    private showStatuses(): void {
        const vault = this.statuses.get(this.deviceSettings?.vaultId ?? "");
        if (!vault) return;
        if (vault.state === "stopped") return this.setStatus(vault);
        const all = [...this.statuses.values()];
        const pending = all.reduce((sum, status) => sum + ("pending" in status ? status.pending : 0), 0);
        const failing = all.find((status) => status.state === "failing" || status.state === "stopped");
        if (failing && "reason" in failing) return this.setStatus({ state: "failing", reason: failing.reason, pending });
        const state = all.some((status) => status.state === "offline") ? "offline" : all.some((status) => status.state === "syncing") ? "syncing" : "synced";
        this.setStatus({ state, pending });
    }
}

export function statusText(status: Status): string {
    switch (status.state) {
        case "synced":
            return "Synchronised";
        case "syncing":
            return `Synchronising ${status.pending}`;
        case "offline":
            return status.pending > 0 ? `Offline, ${status.pending} waiting` : "Offline";
        case "failing":
            return `Sync failing: ${status.reason}`;
        case "stopped":
            return status.reason === "Not set up." ? "Sync not set up" : `Sync stopped: ${status.reason}`;
    }
}
