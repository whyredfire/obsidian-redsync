import type { Status } from "@redsync/shared/engine";

/** The status as the status bar and the settings show it. */
export const statusText = (status: Status) => {
  switch (status.state) {
    case "synced": {
      return "Synchronised";
    }

    case "syncing": {
      return `Synchronising ${status.pending}`;
    }

    case "offline": {
      return status.pending > 0
        ? `Offline, ${status.pending} waiting`
        : "Offline";
    }

    case "failing": {
      return `Sync failing: ${status.reason}`;
    }

    default: {
      return status.reason === "Not set up."
        ? "Sync not set up"
        : `Sync stopped: ${status.reason}`;
    }
  }
};
