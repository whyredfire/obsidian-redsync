# Linux client

`clients/cli/` is Red Sync for Linux without Obsidian: one executable that keeps a folder in sync as one more device. It runs the same synchronisation code as the plug-in, from `clients/shared/` (`engine.ts`, `merge.ts`, `crypto.ts`, `connection.ts`), so it merges and resolves conflicts exactly as Obsidian does.

## How it works

The shared code imports `obsidian`. The build (`clients/cli/build.ts`) points that import at `clients/cli/src/obsidian.ts`, which provides what the code uses of Obsidian on a plain folder:

| Obsidian | Here |
| --- | --- |
| `app.vault`: files, folders, read, write, `process`, trash | `Vault`: the folder on disk with an index in memory, as Obsidian keeps one |
| Vault events | Raised for every write through the vault, as Obsidian does: the engine relies on them to upload what it wrote itself (a merge, a conflicted copy) |
| Changes made outside Obsidian | A file watcher says when to look; `rescan()` compares the disk with the index and reports what changed. It also runs every minute, for what a watcher can miss |
| `requestUrl` | `fetch` |
| `parseYaml` | Bun's YAML parser |
| Open editors | None: the engine always reads and writes the files |
| IndexedDB state | `clients/cli/src/state.ts`: SQLite in `.redsync/state.db` |

The type check (`bun run check`) compiles the shared code against this file, so a new Obsidian call in the shared code fails it until the call is added here.

`clients/cli/src/main.ts` is the command line: `join` (with a setup link), `watch`, `sync` (once, then exits 0 when in sync, 1 when not, 3 when the device was disconnected), and `update`.

`update` (`clients/cli/src/update.ts`) asks GitHub for the latest release, downloads the executable for this processor next to the running one, and replaces it with a rename only once the download runs and reports the release's version. A debug build (`0.2.3-debug.…`) counts as older than the release it comes before. `bun run test` covers it against a release served locally.

`watch` and `sync` take several folders, and a folder whose subfolders were joined (as a link for several [shared folders](shared-folders.md) makes) stands for all of them. Each folder gets its own engine, state, and lock, in one process; a folder whose device is disconnected stops on its own, and the process exits 3 only when none is left.

The client does not keep shared folders apart itself: it says so when connecting (`shares: false`), so a vault with shared folders refuses it as a whole-vault device. Joined to a shared folder, it is an ordinary device of that folder's vault.

## The folder

- Names starting with a dot are not part of the vault, as in Obsidian: `.obsidian`, `.git`, editors' temporary files.
- `.redsync/` holds `config.json` (the token and, for an encrypted vault, the passphrase, readable only by the owner), the state, and a lock so that only one process runs per folder.
- Files deleted by other devices go to `.trash/`.

## Safety

- Names from other devices that would land outside the folder (`..`), be hidden, or go through a symbolic link are refused, and never written.
- Symbolic links in the folder are not followed.
- Files are written to a temporary file and renamed into place, so nothing reads half a note.
- A folder that disappears (an unmounted disk) stops the client rather than being passed on as deletions.

## Known limits

- **A new connection per request.** Bun keeps pooled HTTP connections that a network change left dead, which hung the client for minutes after reconnecting; each request now opens its own, at the cost of a TLS handshake each. Pool them again if Bun drops dead connections itself.
- **YAML**: Bun's parser, not Obsidian's, decides whether a merged note's properties are valid; a rare note one accepts and the other refuses merges differently.
- **No network events**: Obsidian checks the connection when the network returns; the client finds a dead connection by its pings (within 30 s) and then reconnects with back-off (up to 30 s).
- **Size**: about 111 MB, most of it Bun itself, and about 45 MB of memory. The trimming and machine-code options in Bun's documentation are not in Bun 1.4.5.

## Building

```sh
cd clients && bun install   # the workspace, with the shared code
cd cli && bun run check && bun run build
```

`bun run build` (Bun 1.5 or later) writes the executable for the machine you are on, `build/redsync-linux-x64` or `build/redsync-linux-arm64`: compiled to machine code ahead of time and trimmed of the Bun APIs it never calls, about 45 MB. Ahead-of-time compilation cannot cross-compile, so the release builds each processor on a runner of its own. The test bench's `cli` containers run them; see [Test bench](testing.md).
