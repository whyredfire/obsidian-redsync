import { FuzzySuggestModal } from "obsidian";
import type { App, TFolder } from "obsidian";

/** Picks a folder to share with a Linux device. */
export class FolderModal extends FuzzySuggestModal<TFolder> {
  private readonly folders: TFolder[];
  private readonly chosen: (folder: TFolder) => void;

  constructor(app: App, folders: TFolder[], chosen: (folder: TFolder) => void) {
    super(app);
    this.folders = folders;
    this.chosen = chosen;
    this.setPlaceholder("Choose a folder to share with a Linux device");
  }

  getItems() {
    return this.folders;
  }

  // oxlint-disable-next-line class-methods-use-this -- Obsidian calls it as a method of FuzzySuggestModal
  getItemText(folder: TFolder) {
    return folder.path;
  }

  onChooseItem(folder: TFolder) {
    this.chosen(folder);
  }
}
