import { call } from "@redsync/shared/connection";
import {
  encryptedCodec,
  newVaultKeys,
  openFromLink,
} from "@redsync/shared/crypto";
import type { Joined } from "@redsync/shared/protocol/Joined";
import { ButtonComponent, Modal, Platform, SettingGroup } from "obsidian";
import type { App, Setting } from "obsidian";

import { buttonBar } from "./button-bar";
import type RedSyncPlugin from "./main";
import { notify } from "./notify";
import { parseSetupLink, setupLink } from "./setup-link";
import type { SetupLink } from "./setup-link";

export { AddDeviceModal } from "./add-device-modal";

export { ConfirmModal } from "./confirm-modal";

export { LinkModal } from "./link-modal";

export { parseSetupLink, setupLink, sharesLink } from "./setup-link";

export type { SetupLink } from "./setup-link";

export { TextModal } from "./text-modal";

const MIN_PASSPHRASE_LENGTH = 8;

const defaultDeviceName = () => {
  if (Platform.isIosApp) {
    return Platform.isTablet ? "iPad" : "iPhone";
  }

  if (Platform.isAndroidApp) {
    return Platform.isTablet ? "Android tablet" : "Android phone";
  }

  if (Platform.isMacOS) {
    return "Mac";
  }

  if (Platform.isWin) {
    return "Windows computer";
  }

  return "Linux computer";
};

const passwordField = (setting: Setting, onChange: (value: string) => void) =>
  setting.addText((text) => {
    text.inputEl.type = "password";
    text.onChange(onChange);
  });

const group = (containerEl: HTMLElement, heading?: string) => {
  const settings = new SettingGroup(containerEl);

  if (heading) {
    settings.setHeading(heading);
  }

  return settings;
};

const add = (settings: SettingGroup, name: string, desc?: string) => {
  let added: Setting | undefined;
  settings.addSetting((setting) => {
    added = setting.setName(name);

    if (desc) {
      setting.setDesc(desc);
    }
  });

  if (!added) {
    throw new Error("Obsidian did not add the setting.");
  }

  return added;
};

const checkServer = (text: string) => {
  const server = text.trim().replace(/\/+$/u, "");

  if (!/^https?:\/\/[^/]+/u.test(server)) {
    throw new Error("Enter the server address, starting with https://.");
  }

  return server;
};

/** Connects this vault: a new vault with an invite code, or an existing one with a setup link. */
export class SetupModal extends Modal {
  private message?: HTMLElement;
  private joinedBeforeAMistypedPassphrase?: { server: string; joined: Joined };
  private readonly plugin: RedSyncPlugin;
  private readonly link?: SetupLink;

  constructor(app: App, plugin: RedSyncPlugin, link?: SetupLink) {
    super(app);
    this.plugin = plugin;
    this.link = link;
  }

  onOpen() {
    if (this.link) {
      this.showJoin();
    } else {
      this.showStart();
    }
  }

  private reset(title: string) {
    this.contentEl.empty();
    this.setTitle(title);
  }

  private showStart() {
    this.reset("Set up Red Sync");
    const choices = group(this.contentEl);
    add(
      choices,
      "Start a new vault",
      "Upload this vault to your server, with the invite code from the server's owner."
    ).addButton((button) =>
      button
        .setButtonText("Start")
        .setCta()
        .onClick(() => this.showCreate())
    );
    add(
      choices,
      "Join a vault",
      "Download a vault that another of your devices already synchronises, with its setup link."
    ).addButton((button) =>
      button.setButtonText("Join").onClick(() => this.showJoin())
    );
  }

  private showCreate() {
    this.reset("Start a new vault");

    const form = {
      server: "",
      invite: "",
      name: this.app.vault.getName(),
      device: defaultDeviceName(),
      encrypt: true,
      passphrase: "",
      repeat: "",
    };

    const server = group(this.contentEl, "Server");
    add(server, "Address").addText((t) =>
      t
        .setPlaceholder("https://sync.example.com")
        .onChange((v) => (form.server = v))
    );
    add(server, "Invite code", "From the server's owner.").addText((t) =>
      t.setPlaceholder("XXXX-XXXX-…").onChange((v) => (form.invite = v))
    );

    const vault = group(this.contentEl, "This vault");
    add(vault, "Vault name").addText((t) =>
      t.setValue(form.name).onChange((v) => (form.name = v))
    );
    add(vault, "This device's name").addText((t) =>
      t.setValue(form.device).onChange((v) => (form.device = v))
    );

    const encryption = group(this.contentEl, "Encryption");

    const toggle = add(
      encryption,
      "End-to-end encryption",
      "The server stores only what it cannot read."
    );

    const passphrase = passwordField(
      add(
        encryption,
        "Passphrase",
        "Every device needs it. Nobody can recover your notes without it."
      ),
      (v) => (form.passphrase = v)
    );

    const repeat = passwordField(
      add(encryption, "Repeat the passphrase"),
      (v) => (form.repeat = v)
    );

    toggle.addToggle((t) =>
      t.setValue(true).onChange((on) => {
        form.encrypt = on;
        passphrase.settingEl.toggle(on);
        repeat.settingEl.toggle(on);
      })
    );

    this.message = this.contentEl.createEl("p", { cls: "mod-warning" });

    const create = new ButtonComponent(buttonBar(this.contentEl))
      .setButtonText("Create and upload")
      .setCta();

    create.onClick(() =>
      this.busy(create.buttonEl, "Creating…", async () => {
        const address = checkServer(form.server);

        if (!form.invite.trim()) {
          throw new Error("Enter the invite code.");
        }

        if (form.encrypt && form.passphrase.length < MIN_PASSPHRASE_LENGTH) {
          throw new Error("Use a passphrase of at least 8 characters.");
        }

        if (form.encrypt && form.passphrase !== form.repeat) {
          throw new Error("The passphrases do not match.");
        }

        const keys = form.encrypt
          ? await newVaultKeys(form.passphrase)
          : { kdfSalt: null, keyCheck: null };

        const joined = await call<Joined>(address, "POST", "/vaults", {
          json: {
            invite: form.invite,
            name: form.name,
            deviceName: form.device,
            encrypted: form.encrypt,
            ...keys,
          },
        });

        await this.finish(
          address,
          joined,
          form.device,
          form.encrypt ? form.passphrase : undefined
        );
      })
    );
  }

  private showJoin() {
    this.reset("Join a vault");

    const form = {
      link: this.link ? setupLink(this.link) : "",
      device: defaultDeviceName(),
      passphrase: "",
    };

    const fields = group(this.contentEl);

    if (!this.link) {
      add(
        fields,
        "Setup link",
        "On a device that already synchronises: Red Sync's settings, 'Add a device'."
      ).addText((t) =>
        t
          .setPlaceholder("obsidian://red-sync?…")
          .onChange((v) => (form.link = v))
      );
    }

    add(fields, "This device's name").addText((t) =>
      t.setValue(form.device).onChange((v) => (form.device = v))
    );

    const passphrase = passwordField(
      add(fields, "Passphrase", "The vault's encryption passphrase."),
      (v) => (form.passphrase = v)
    );

    passphrase.settingEl.hide();

    this.message = this.contentEl.createEl("p", { cls: "mod-warning" });

    const join = new ButtonComponent(buttonBar(this.contentEl))
      .setButtonText("Join and download")
      .setCta();

    const run = () =>
      this.busy(join.buttonEl, "Joining…", async () => {
        const link = parseSetupLink(form.link);

        if (!link) {
          throw new Error("This is not a Red Sync setup link.");
        }

        if (!this.joinedBeforeAMistypedPassphrase) {
          const server = checkServer(link.server);

          const joined = await call<Joined>(
            server,
            "POST",
            `/vaults/${link.vault}/devices`,
            {
              json: { code: link.code, deviceName: form.device },
            }
          );

          this.joinedBeforeAMistypedPassphrase = { server, joined };
        }

        const { server, joined } = this.joinedBeforeAMistypedPassphrase;
        let secret: string | undefined;

        if (joined.vault.encrypted) {
          secret = form.passphrase;

          if (!secret && link.key && joined.sealed) {
            secret = await openFromLink(link.key, joined.sealed).catch(
              () => ""
            );
          }

          try {
            const { kdfSalt, keyCheck } = joined.vault;

            if (kdfSalt === null || keyCheck === null) {
              throw new Error(
                "The server sent no key for this encrypted vault."
              );
            }

            await encryptedCodec(secret ?? "", kdfSalt, keyCheck);
          } catch (error) {
            passphrase.settingEl.show();
            throw form.passphrase
              ? error
              : new Error("Enter the vault's passphrase.");
          }
        }

        await this.finish(server, joined, form.device, secret);
      });

    join.onClick(run);

    if (this.link) {
      void run();
    }
  }

  private async finish(
    server: string,
    joined: Joined,
    deviceName: string,
    passphrase?: string
  ) {
    await this.plugin.connect(server, joined, deviceName.trim(), passphrase);
    this.close();
    notify("Red Sync is set up. Synchronising now.");
  }

  private async busy(
    button: HTMLButtonElement,
    label: string,
    work: () => Promise<void>
  ) {
    const original = button.textContent;
    button.disabled = true;
    button.textContent = label;
    this.message?.setText("");

    try {
      await work();
    } catch (error) {
      this.message?.setText(
        error instanceof Error ? error.message : String(error)
      );
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }
}
