# Red Sync: notes for coding assistants

Red Sync synchronises Obsidian vaults between a person's own devices through a self-hosted server, with Cloudflare R2 as the long-term backup. Several people (a family) can share one server; each owns their own vaults. Developer documentation is in `docs/`; the design is in `docs/design.md` (kept out of git). The README is for users: keep development detail in `docs/`.

## Layout

- `clients/`: the TypeScript, as a Bun workspace of four packages installed together (one `bun.lock`, with the lint and format configs). `manifest.json` and `versions.json` stay at the repository root, where Obsidian reads them.
- `clients/shared/`: `@redsync/shared`, the synchronisation that both clients run, imported as `@redsync/shared/<module>` (the modules are listed in its `package.json`).
    - `engine.ts`: synchronisation. `merge.ts`: three-way merge (lines first, then characters). `crypto.ts`: end-to-end encryption, mirrored by `server/src/export.rs` (the fixture in `server/tests/fixtures/` comes from `clients/shared/scripts/crypto.fixture.ts`). `connection.ts`: the server's HTTP and WebSocket API. `state.ts`: what the engine needs of a device's local state. `protocol/`: the message types (generated).
    - The shared code imports `obsidian`; each client resolves it: the plug-in to Obsidian, the Linux client to `clients/cli/src/obsidian.ts`.
- `clients/plugin/`: the Obsidian plug-in (TypeScript, Bun, esbuild). Plug-in ID `red-sync`; needs Obsidian 1.13.0 or later. `manifest.json` and `versions.json` are at the repository root, where Obsidian reads them; the plug-in is in Obsidian's community directory (https://community.obsidian.md/plugins/red-sync).
    - `shares.ts`: shared folders (`docs/shared-folders.md`), each synchronised by an engine of its own beside the vault's. `state.ts`: the local state in IndexedDB.
- `clients/cli/`: the Linux client without Obsidian (`redsync join | watch | sync`), one Bun executable per processor (linux-x64, linux-arm64). It runs the shared code; the build points its `obsidian` import at `clients/cli/src/obsidian.ts`, which provides what they use of Obsidian on a plain folder, and `clients/cli/src/state.ts` keeps the state in SQLite. A new Obsidian call in the shared code must be added there too (`bun run check` fails until it is).
- `server/`: the sync server (Rust, axum, SQLite). `src/protocol.rs` defines every message; `cargo test` regenerates their TypeScript types in `clients/shared/src/protocol/` (commit them, never edit them by hand).
- `clients/testbench/`: docker compose with two Obsidian containers (devices A and B), a Linux client container (device C), and the server, plus scripts that drive the devices over the Chrome DevTools Protocol. Device B's vault is on a case-insensitive file system; its network to the server can be cut.
- `chart/`: the Helm chart (server with a Litestream sidecar, one pod, `Recreate`); `version-bump.mjs` sets its `appVersion` to each release; bump its own `version` by hand when the chart changes.
- `deploy/`: the production compose file (server and Litestream). HTTPS is left to the operator's own reverse proxy; keep anything host-specific out of it.

## Conventions

- After setup, never interrupt the user: no unprompted dialogues. Decide automatically, log the decision, show at most one plain notice, and respect 'Silence notifications'.
- User interface uses only Obsidian's own components (declarative settings, `Modal`, `Setting`, `Notice`); no UI framework.
- User-facing text is English, written in British English, without contractions.
- The server never reads note content: devices merge, encrypt, and decrypt.
- Do not stage or commit; the user reviews and commits.
- Test only in the testbench containers. Never start, open, or control the Obsidian app on the host.

Before changing synchronisation, run the test bench suites and several fuzz seeds; most bugs so far showed only there.

## Commands

```sh
cd clients && bun install                   # the workspace: shared, plugin, cli, testbench
cd clients && bun run check                 # lint and formatting (oxlint and oxfmt, redoost's Ultracite setup); bun run fix applies fixes
cd clients && bun run test                  # unit tests of shared, plugin, and cli
cd clients/shared && bun run check          # type check of the shared code against Obsidian's types
cd clients/plugin && bun run build          # plug-in into clients/plugin/build/
cd clients/cli && bun run check && bun run build   # Linux client into clients/cli/build/
cd server && cargo test                     # server tests; regenerates clients/shared/src/protocol/
cd clients/testbench && docker compose up -d --build && bun run smoke
cd clients/testbench && bun run sync && bun run sync:encrypted && bun run drill
cd clients/testbench && bun run cli && bun run cli:encrypted   # device A with the Linux client; CLI_PLATFORM=linux/amd64 docker compose up -d cli for the x64 build
cd clients/testbench && bun run shares && bun run shares:encrypted   # shared folders: A shares, B follows, C joins only the folder
cd clients/testbench && bun run fuzz -- --seed 1 [--safe]   # random use of both devices; failures print the seed
cd clients/testbench && docker compose --profile parallel up -d && bun run all   # every suite, side by side on three pairs of devices
cd clients/testbench && docker compose exec server redsync-server user add <name>   # prints an invite code
```

The server is configured by environment variables: `REDSYNC_DATA` (data folder), `REDSYNC_STORE` (`s3://bucket/prefix` with the standard `AWS_*` variables, or `file:///path`), `REDSYNC_CACHE_MAX`, `REDSYNC_MAX_FILE`, `REDSYNC_SNAPSHOT_HOURS`, `REDSYNC_LISTEN`, `REDSYNC_DEBUG` (detailed log, without paths), `REDSYNC_LOG_FORMAT` (`text`, or `json` for log collectors, which the chart sets). Fixed limits are in `server/src/config.rs`, with the oldest plug-in the server accepts (`OLDEST_PLUGIN`) and the version below which it asks devices to update (`DEPRECATED_BELOW`); raise them by hand.

Device A: https://localhost:47381 (DevTools port 47391). Device B: https://localhost:47382 (DevTools port 47392). Server: http://localhost:47380. The `parallel` profile adds pairs 2 and 3 on ports 20 and 40 higher; scripts pick a pair with `LANE=2`.
