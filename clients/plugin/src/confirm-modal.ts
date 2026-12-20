import { ButtonComponent, Modal } from "obsidian";
import type { App } from "obsidian";

import { buttonBar } from "./button-bar";

/** A question with a destructive answer. */
export class ConfirmModal extends Modal {
  constructor(
    app: App,
    title: string,
    text: string,
    action: string,
    onConfirm: () => void | Promise<void>
  ) {
    super(app);
    this.setTitle(title);
    this.contentEl.createEl("p", { text });
    const buttons = buttonBar(this.contentEl);
    new ButtonComponent(buttons)
      .setButtonText(action)
      .setWarning()
      .onClick(() => {
        this.close();
        void onConfirm();
      });
    new ButtonComponent(buttons)
      .setButtonText("Cancel")
      .onClick(() => this.close());
  }
}
