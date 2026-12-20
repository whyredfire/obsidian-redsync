import { call } from "@redsync/shared/connection";
import { isText, toText } from "@redsync/shared/merge";
import type { DeviceInfo } from "@redsync/shared/protocol/DeviceInfo";
import type { VersionEntry } from "@redsync/shared/protocol/VersionEntry";
import { Modal, Setting } from "obsidian";
import type { App } from "obsidian";

import type RedSyncPlugin from "./main";
import { notify } from "./notify";
import { TextModal } from "./setup";

const attempt = async (action: () => Promise<void>) => {
  try {
    await action();
  } catch (error) {
    notify(
      `Red Sync: this version cannot be loaded: ${error instanceof Error ? error.message : String(error)}`
    );
  }
};

/** The server's versions of one file, to look at or put back. */
export class HistoryModal extends Modal {
  private readonly plugin: RedSyncPlugin;
  private readonly path: string;

  constructor(app: App, plugin: RedSyncPlugin, path: string) {
    super(app);
    this.plugin = plugin;
    this.path = path;
    this.setTitle(`History of ${path.slice(path.lastIndexOf("/") + 1)}`);
  }

  async onOpen() {
    const status = this.contentEl.createEl("p", { text: "Loading…" });

    try {
      const [versions, devices] = await Promise.all([
        this.engine().versions(this.path),
        this.devices(),
      ]);

      status.setText(
        versions.length
          ? "Changes from the last 30 days, newest first."
          : "No changes in the last 30 days."
      );

      for (const [i, version] of versions.entries()) {
        this.show(version, i === 0, devices);
      }
    } catch (error) {
      status.setText(
        `The history cannot be loaded: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private engine() {
    const engine = this.plugin.engineFor(this.path);

    if (!engine) {
      throw new Error("Red Sync is not running.");
    }

    return engine;
  }

  private show(
    version: VersionEntry,
    current: boolean,
    devices: Map<string, string>
  ) {
    const from =
      version.deviceId === this.engine().account.deviceId
        ? "this device"
        : (devices.get(version.deviceId) ?? "a removed device");

    let what = current ? "Current version" : "Saved";

    if (version.blobId === null) {
      what = "Deleted";
    }

    const setting = new Setting(this.contentEl)
      .setName(new Date(version.createdAt).toLocaleString())
      .setDesc(`${what}, from ${from}`);

    const { blobId } = version;

    if (blobId === null) {
      return;
    }

    if (isText(this.path)) {
      setting.addButton((button) =>
        button.setButtonText("Show").onClick(() =>
          attempt(async () => {
            const text = toText(await this.engine().versionData(blobId));
            new TextModal(this.app, setting.nameEl.getText(), text).open();
          })
        )
      );
    }

    if (current) {
      return;
    }

    setting.addButton((button) =>
      button.setButtonText("Restore").onClick(() =>
        attempt(async () => {
          await this.engine().restore(
            this.path,
            await this.engine().versionData(blobId)
          );
          notify(
            `Red Sync: restored ${this.path} as it was on ${setting.nameEl.getText()}.`
          );
          this.close();
        })
      )
    );
  }

  private async devices() {
    const { serverUrl, vaultId, token } = this.engine().account;

    const list = await call<DeviceInfo[]>(
      serverUrl,
      "GET",
      `/vaults/${vaultId}/devices`,
      { token }
    );

    return new Map(list.map((device) => [device.id, device.name]));
  }

  onClose() {
    this.contentEl.empty();
  }
}
