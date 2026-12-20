import { spawnSync } from "node:child_process";
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";

const versionNumbers = (version: string) =>
  version
    .split("-")[0]
    .split(".")
    .map((part) => Number(part) || 0);

/** Whether `latest` should replace `current`: newer, or the same release of which `current` is a pre-release (debug) build. */
export const isNewer = (latest: string, current: string) => {
  const [a, b] = [versionNumbers(latest), versionNumbers(current)];

  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) {
      return (a[i] ?? 0) > (b[i] ?? 0);
    }
  }

  return current.includes("-") && !latest.includes("-");
};

/**
 * Replaces `target` (this program, version `current`) with the release `releases` describes, when it is newer.
 * Returns what happened; throws with a message for the person.
 */
export const update = async (
  releases: string,
  target: string,
  current: string,
  arch: string = process.arch
) => {
  if (arch !== "x64" && arch !== "arm64") {
    throw new Error(`There is no release for this processor (${arch}).`);
  }

  const response = await fetch(releases, {
    headers: { accept: "application/vnd.github+json" },
  });

  if (!response.ok) {
    throw new Error(
      `Could not ask GitHub for the latest release (HTTP ${response.status}).`
    );
  }

  // SAFETY: the GitHub releases API returns tag_name and assets for a release.
  const release = (await response.json()) as {
    tag_name: string;
    assets: { name: string; browser_download_url: string }[];
  };

  const latest = release.tag_name.replace(/^v/u, "");

  if (!isNewer(latest, current)) {
    return `redsync ${current} is up to date (latest release: ${latest}).`;
  }

  const asset = release.assets.find(
    (candidate) => candidate.name === `redsync-linux-${arch}`
  );

  if (!asset) {
    throw new Error(`Release ${latest} has no redsync-linux-${arch}.`);
  }

  // WARNING: download next to the program, so the rename that replaces it stays on one file system and is atomic.
  const download = `${target}.update-${process.pid}`;

  try {
    const binary = await fetch(asset.browser_download_url);

    if (!binary.ok) {
      throw new Error(`HTTP ${binary.status} for ${asset.name}`);
    }

    writeFileSync(download, new Uint8Array(await binary.arrayBuffer()));
    chmodSync(download, 0o755);

    const reported = spawnSync(download, ["--version"], {
      encoding: "utf-8",
    }).stdout?.trim();

    if (reported !== latest) {
      throw new Error(
        `the downloaded program reports ${reported || "nothing"}, not ${latest}`
      );
    }

    renameSync(download, target);
  } catch (error) {
    rmSync(download, { force: true });
    // SAFETY: only read as an optional string; anything else fails the comparisons below.
    const { code } = error as { code?: string };

    if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
      throw new Error(
        `Cannot write to ${target}. Run it again with sudo: sudo redsync update`,
        { cause: error }
      );
    }

    throw new Error(
      `Update failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  return `Updated redsync ${current} to ${latest}. Restart running 'redsync watch' processes, such as: systemctl --user restart redsync`;
};
