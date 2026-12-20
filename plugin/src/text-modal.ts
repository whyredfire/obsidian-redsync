import { ButtonComponent, Modal } from "obsidian";
import type { App } from "obsidian";

import { buttonBar } from "./button-bar";

/** Read-only text with a copy button: the log, or the passphrase. */
export class TextModal extends Modal {
  constructor(app: App, title: string, text: string) {
    super(app);
    this.setTitle(title);
    this.contentEl.createEl("pre", { cls: "red-sync-text", text });

    const copy = new ButtonComponent(buttonBar(this.contentEl)).setButtonText(
      "Copy"
    );

    copy.onClick(async () => {
      await navigator.clipboard.writeText(text);
      copy.setButtonText("Copied");
    });
  }
}
