import { ButtonComponent, Modal } from "obsidian";
import type { App } from "obsidian";

import { buttonBar } from "./button-bar";

/** The setup link for a Linux device to join shared folders: copied, as the Linux client has no camera. */
export class LinkModal extends Modal {
  private readonly create: () => Promise<string>;
  private readonly folders: string[];

  constructor(app: App, create: () => Promise<string>, folders: string[]) {
    super(app);
    this.create = create;
    this.folders = folders;
  }

  async onOpen() {
    this.setTitle("Link for a Linux device");

    const status = this.contentEl.createEl("p", {
      text: "Creating a setup link…",
    });

    try {
      const link = await this.create();

      const what =
        this.folders.length === 1
          ? this.folders[0]
          : `${this.folders.length} folders (${this.folders.join(", ")})`;

      status.setText(
        `On the Linux device, run redsync join with this link and a folder for it. It can then read and change ${what}, and nothing else in this vault. The link works once, within 15 minutes; keep it to yourself.`
      );
      this.contentEl.createEl("p", {
        cls: "red-sync-link",
        text: `redsync join '${link}' ~/notes`,
      });

      const copy = new ButtonComponent(buttonBar(this.contentEl))
        .setButtonText("Copy command")
        .setCta();

      copy.onClick(async () => {
        await navigator.clipboard.writeText(`redsync join '${link}' ~/notes`);
        copy.setButtonText("Copied");
      });
    } catch (error) {
      status.setText(
        `No setup link could be created: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
