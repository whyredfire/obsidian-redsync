import { Notice } from "obsidian";

/** Shows an Obsidian notice for `duration` milliseconds, or Obsidian's default. */
export const notify = (message: string, duration?: number) =>
  new Notice(message, duration);
