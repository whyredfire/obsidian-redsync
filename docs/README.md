# Developing Red Sync

This folder is for working on Red Sync. To use it, see the [README](../README.md).

- [Architecture](architecture.md): how devices, the server, and R2 fit together, and how a change travels.
- [Test bench](testing.md): real Obsidian devices in containers, the suites, and running them side by side.
- [Linux client](linux-client.md): how the client without Obsidian reuses the plug-in's synchronisation code.
- [Shared folders](shared-folders.md): one folder of a vault for a Linux client, as a vault of its own on the server.

## The repository

| Folder | What it holds |
| --- | --- |
| `plugin/` | The Obsidian plug-in (TypeScript, built with Bun and esbuild). `engine.ts` synchronises, `merge.ts` merges text three ways (lines first, then characters), `crypto.ts` encrypts end to end, `connection.ts` talks to the server. |
| `server/` | The server (Rust, axum, SQLite). `src/protocol.rs` defines every message. |
| `cli/` | The Linux client without Obsidian: the plug-in's own synchronisation code on a plain folder. |
| `testbench/` | Docker Compose with the server, Obsidian devices, and Linux clients, and the scripts that drive them. |
| `chart/` | The Helm chart: the server with a Litestream sidecar, one pod. |
| `deploy/` | The production Compose file (server and Litestream). |

`manifest.json` and `versions.json` are at the root, where Obsidian looks for them.

## Setting up

You need [Bun](https://bun.sh), Rust (stable), and Docker (OrbStack works on macOS) for the test bench.

```sh
cd plugin && bun install && bun run build && bun run test   # the plug-in into plugin/build/, and its unit tests
cd server && cargo test                                     # the server's tests
cd cli && bun install && bun run check && bun run test && bun run build   # the Linux client into cli/build/ (needs plugin/node_modules)
```

`cargo test` also writes the TypeScript types of every message to `plugin/src/protocol/`. Commit them with the change to `protocol.rs`, and never edit them by hand.

Then see [Test bench](testing.md). Most bugs in synchronisation so far showed only there, so run its suites and a few fuzz seeds before changing anything in `engine.ts`, `merge.ts`, or `connection.ts`.

## Conventions

- **Never interrupt the user after setup.** No dialogue opens by itself: decide automatically, log the decision, and show at most one plain notice, which 'Silence notifications' turns off.
- **Obsidian's own interface components only** (declarative settings, `Modal`, `Setting`, `Notice`); no interface framework.
- **Text people read is in British English, without contractions**: notices, settings, log lines, command-line output.
- **The server never reads note content.** Devices merge, encrypt, and decrypt; the server stores versions and passes changes on.
- **Comments say why**, not what changed. A deliberate shortcut gets a comment starting `shortcut:` with its limit and when to do better.

## Versions and releases

Run the **release** workflow on GitHub with a version such as `2.0.0`. It tests the server and the plug-in, builds the server image (amd64 and arm64), sets the version (`version-bump.mjs`: `manifest.json`, `versions.json`, and the chart's `appVersion`), builds the plug-in, builds the Linux client on an x64 and an arm64 runner, then tags and publishes a GitHub release with `main.js`, `manifest.json`, `styles.css`, `redsync-linux-x64`, and `redsync-linux-arm64`. The image goes to `ghcr.io/whyredfire/obsidian-redsync` as the version and `latest`. Everything is built and tested before anything is published, so a failed build stops the release.

Bump the chart's own `version` by hand when the chart changes.

Devices send their version when they connect; the Linux client sends the plug-in's, from `manifest.json`. In `server/src/config.rs`:

- `OLDEST_PLUGIN`: older devices are refused and told to update.
- `DEPRECATED_BELOW`: older devices still synchronise but are asked to update. Raise it a release or more before `OLDEST_PLUGIN`.
- `REPORTS_APPLIED_FROM`: devices from this version on report which changes they have applied.

Only the major, minor, and patch parts count, so `0.2.2-debug.3` is 0.2.2. The protocol version (`PROTOCOL_VERSION` in `connection.ts`, checked by the server) guards the messages themselves.
