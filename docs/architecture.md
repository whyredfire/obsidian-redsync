# Architecture

Red Sync keeps each vault on every device whole. The server keeps the history of every file and passes changes between devices; Cloudflare R2 holds the files and the server's database for the long term.

- **Devices**: Obsidian with the plug-in, or the Linux client. Each holds the whole vault, merges, and encrypts.
- **The server** (SQLite): versions, the log of changes, and a cache of recent files. Devices reach it over HTTPS and one WebSocket each.
- **R2**: every version, a snapshot of each vault, and (through Litestream) the server's database.

## Devices

Each device remembers, for every path, the version it last agreed with the server and that version's content ID, plus a cursor: the number of the last change it applied. The plug-in keeps this in IndexedDB, the Linux client in SQLite.

**A local change** waits until typing pauses (1 s, at most 3 s), then is committed over the WebSocket as "this path, new content X, based on version N". Uploads go in batches of up to 50 paths. When the server does not have content X yet, the device uploads it over HTTPS and commits again.

**A change from another device** arrives as a numbered change on the WebSocket. The device downloads the content and writes the file. When the file changed here as well since the last sync, the device merges:

- Text is merged three ways against the version both started from: lines first, then characters. A note's properties (YAML) must still parse afterwards.
- When a merge is impossible (binary files, overlapping edits), the newer version stays at the path and the other is saved next to it as "Name (Conflicted copy 202612101430).ext". Nothing is thrown away.
- An edit beats a deletion.

**Folders** are entries of their own (paths ending in "/"), so empty folders reach other devices too.

**Safety checks**: many files gone at once (over 20, and over a quarter of the vault) is treated as a vault not all there rather than passed on as deletions. A file the server refuses as too large stays on its device. A file that cannot be written here, or has a name this device cannot use, is skipped with one notice rather than holding up everything after it.

**Comparing everything**: a new device, a server whose history changed, or 'Check everything again' compares every file with the server's listing, then catches up from the listing's position.

## The server

The server never reads note content. For each vault it keeps the versions of every path, a log of numbered changes, and an epoch, which changes when its history starts again (after a restore), telling devices to compare everything.

A commit whose base version is no longer the newest is answered "conflict" with the newest version; the device merges and commits again. Devices ping every 20 s with the change they have applied, which the devices list shows as how far behind each one is.

History keeps every version for an hour, then one per device and file for each 10 minutes of editing, for 30 days. Content lives in R2, with recent files in a local cache. Every 6 hours a snapshot of each changed vault goes to R2, from which `redsync-server restore` rebuilds a lost database and `redsync-server export` writes a vault as plain files without a server.

## End-to-end encryption

Chosen per vault when it is created. The passphrase is stretched (PBKDF2, 600,000 rounds) into keys on each device:

- Path and content IDs are HMACs, so the server cannot confirm a guessed name or file.
- Content and metadata (path, modification time, size) are encrypted with AES-256-GCM.
- A key check stored with the vault tells a device whether a passphrase is right.

A setup link for a new device carries a one-time key; the passphrase, sealed with it, waits on the server for up to 15 minutes and is handed over once. `server/src/export.rs` mirrors `clients/shared/src/crypto.ts`; the fixture in `server/tests/fixtures/` (from `clients/shared/scripts/crypto.fixture.ts`) keeps the two in step.

## Shared folders

A folder of a vault can be shared with a Linux device, which then synchronises that folder and nothing else. On the server, the folder is a vault of its own, with its own key, devices, and history; Obsidian devices run one engine for the vault and one for each shared folder, and the vault's engine leaves those folders alone. The design, including roles, seals, renames, and old devices, is in [Shared folders](shared-folders.md).

