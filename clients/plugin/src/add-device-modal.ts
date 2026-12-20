import { call } from "@redsync/shared/connection";
import { sealForLink } from "@redsync/shared/crypto";
import type { Enrolment } from "@redsync/shared/protocol/Enrolment";
import { ButtonComponent, Modal } from "obsidian";
import type { App } from "obsidian";
// oxlint-disable-next-line import/no-named-as-default -- the package's type declarations offer only the default export
import qrcode from "qrcode-generator";

import { buttonBar } from "./button-bar";
import type RedSyncPlugin from "./main";
import { setupLink } from "./setup-link";

/** Shows a one-use setup link and its QR code for another device. */
export class AddDeviceModal extends Modal {
  private readonly plugin: RedSyncPlugin;

  constructor(app: App, plugin: RedSyncPlugin) {
    super(app);
    this.plugin = plugin;
  }

  async onOpen() {
    this.setTitle("Add a device");
    const settings = this.plugin.deviceSettings;

    const status = this.contentEl.createEl("p", {
      text: "Creating a setup link…",
    });

    try {
      if (!settings) {
        throw new Error("Set up sync first.");
      }

      // WARNING: the passphrase travels sealed on the server; only this link can open it, once, within 15 minutes
      const handover = settings.encrypted
        ? await sealForLink(this.plugin.passphrase() ?? "")
        : undefined;

      const enrolment = await call<Enrolment>(
        settings.serverUrl,
        "POST",
        `/vaults/${settings.vaultId}/enrolments`,
        {
          token: this.plugin.token() ?? undefined,
          json: { sealed: handover?.sealed ?? null },
        }
      );

      const link = setupLink({
        server: settings.serverUrl,
        vault: settings.vaultId,
        code: enrolment.code,
        key: handover?.key,
      });

      status.setText(
        `Scan this code with the new device's camera, or open the link there; it sets Red Sync up by itself. It works once, within 15 minutes${
          settings.encrypted
            ? ", and passes on the passphrase, so keep it to yourself."
            : "."
        }`
      );
      const qr = qrcode(0, "M");
      qr.addData(link);
      qr.make();
      this.contentEl.createEl("img", {
        cls: "red-sync-qr",
        attr: { src: qr.createDataURL(5, 4), alt: "Setup QR code" },
      });
      this.contentEl.createEl("p", { cls: "red-sync-link", text: link });

      const copy = new ButtonComponent(buttonBar(this.contentEl))
        .setButtonText("Copy link")
        .setCta();

      copy.onClick(async () => {
        await navigator.clipboard.writeText(link);
        copy.setButtonText("Copied");
      });
    } catch (error) {
      status.setText(
        `No setup link could be created: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
