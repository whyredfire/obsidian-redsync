# Shared folders

A shared folder is a folder of a vault that a Linux client synchronises on its own, without being able to read anything else in the vault: AI agents on a server write notes into a project folder, and the notes reach the person's phone, while the rest of the vault never reaches the server. To use it, see the [README](../README.md#shared-folders-for-ai-agents).

## How it works

Each shared folder is a vault of its own on the server, with its own key, devices, history, and change log. The person never sees it as one.

```text
Obsidian vault                      Server
├── Journal/     ┐
├── Work/        ├── the vault      Obsidian devices
├── Agents/      ┘
│   ├── ProjectA/ ── share A        Obsidian devices + Linux client 1
│   └── ProjectB/ ── share B        Obsidian devices + Linux client 2
```

- **The boundary is the key.** A Linux client holds the token and passphrase of the shares it joined, and nothing else. They open those folders whatever runs on the machine, and no other.
- **Obsidian devices synchronise every share.** Each runs one engine for the vault and one per share (`clients/plugin/src/main.ts`); the vault's engine leaves the shared folders alone.
- **To the server, a share is an ordinary vault.** Commits, history, snapshots, and quotas work as for any vault (storage counts towards the same user). What is new is how a share is made, who may join it, and how Obsidian devices find it.

## Devices

| Role | Who | May |
| --- | --- | --- |
| `full` | A device of the vault itself | Everything in the vault, and create, list, rename, and stop its shares |
| `member` | An Obsidian device's stand-in in a share, joined without a link | Synchronise, look at history, create setup links, list and disconnect the share's devices |
| `limited` | A device that joined a share with a link: a Linux client | Synchronise and look at history; rename or disconnect only itself |

A member is tied to the device it stands in for: disconnecting that device, or removing the user, disconnects its members too (`ACTIVE` in `server/src/api.rs`). A limited device is tied to nothing; it keeps working until the share is stopped. With every Obsidian device disconnected, nothing can manage a share any more, and the server's owner disconnects its Linux clients with `redsync-server device revoke`.

## The server

| Route | Token | Does |
| --- | --- | --- |
| `POST /v1/vaults/{vault}/shares` | full | Creates a share (`encrypted`, `kdfSalt`, `keyCheck`, `seal`) and makes the caller a member |
| `GET /v1/vaults/{vault}/shares` | full | The vault's active shares |
| `PATCH /v1/vaults/{vault}/shares/{share}` | full | Replaces the seal: the folder was renamed or moved |
| `DELETE /v1/vaults/{vault}/shares/{share}` | full | Stops sharing: disconnects every device of the share |
| `POST /v1/vaults/{share}/members` | full, of the parent | Joins the caller's member; asked again, gives the same member a new token |
| `POST /v1/vaults/{share}/enrolments` | member | A setup link; whoever joins a share with one is limited |

Each change to a vault's shares sends `sharesChanged` to its connected devices, which fetch the list again.

**The seal** holds the folder's path and the share's passphrase, sealed with the vault's key as metadata is (`codec.seal`); plain JSON when the vault is not encrypted, like everything else in it. The server cannot read it, so the admin list shows a share as `shared folder (id)`, without its name.

**Stopping a share** disconnects its devices, deletes its snapshots at once (so neither a restore nor an export brings it back), and deletes its files after 30 days, as for a removed user.

**Export** (`redsync-server export`) opens each share's seal with the vault's passphrase and writes the share into its folder, so an export is still the whole vault.

## Devices that do not know about shared folders

A device that does not keep shared folders apart would synchronise them through the vault as well. Devices say whether they do when connecting (`shares: true` in `hello`; older plug-ins send nothing):

- Creating a share is refused (409, `outdated`) while any full device of the vault last connected without it, or never connected. The answer names them, and Obsidian shows it.
- In a vault that has shares, a device without it is refused with the 'unsupported version' close (4000), and an older plug-in asks to be updated.

It is a capability rather than a version, so development builds work, and so a Linux client synchronising the whole vault, which does not keep shares apart either, is refused too. A Linux client in a share is unaffected: to it, the share is an ordinary vault.

## Obsidian

Two additions to `SyncEngine`, in `clients/plugin/src/shares.ts`:

- **`owns(path)`**: whether a path is this engine's. The vault's engine owns everything outside the shared folders; a share's engine owns what is inside its folder, not the folder itself. A path an engine does not own is neither uploaded nor written by it.
- **A scoped codec**: paths go to the server relative to the shared folder, and come back inside it. The Linux client holds `Plan.md` at the root of its folder, Obsidian holds `Agents/ProjectA/Plan.md`, and renaming the folder changes nothing on the server.

Every vault event goes to every engine, and each acts on the paths it owns, so a note moved into or out of a shared folder is a deletion in one vault and a creation in the other.

**Starting.** The list of shares is cached in local storage (`red-sync-shares`). Each start reads it before the vault's engine starts, so a device that starts offline still keeps the shared folders out of the vault. Once connected, on `sharesChanged`, and whenever the vault reconnects, the list is fetched again: a new share is joined as a member and started, and a stopped one is forgotten. Its notes stay, and the vault's engine compares everything to take them back.

**Sharing** a folder makes a random passphrase when the vault is encrypted, seals it with the folder's path, creates the share, and uploads the folder's notes into it. Folders do not nest: a folder inside a share, or around one, cannot be shared.

**Renaming** the folder here stops its engine, moves its state to the new path, starts it again, and sends the new seal. The state moves before the engine starts: started first, it would take every note for deleted. Another device renames its own folder when the new seal arrives, unless the new path is taken there, in which case it keeps the old name and shows one notice.

**One status** for all engines: the vault's when stopped, otherwise the worst of them, with what waits added up. 'Pause sync', 'Check everything again', and 'Disconnect this device' apply to every engine; the history view and the log redactor use the engine that owns the path.

**Settings → Shared folders** lists each folder with its Linux devices, **Link**, and **Stop sharing**, and adds a folder with a picker. The folder menu has **Share with a Linux device**, for several folders too. The link dialogue shows the whole `redsync join` command to copy.

## The Linux client

- **A link for one share** is an ordinary setup link, and joins into the folder given.
- **A link for several** (`shares`: base64url JSON of `{ vault, code, key, name }`) makes one folder per share inside the folder given, named after its folder in Obsidian, each with its own `.redsync`.
- **`redsync watch`** takes several folders; a folder whose subfolders were joined stands for all of them. Each gets its own engine, state, and lock, in one process, and log lines say which folder they are about.
- **A stopped share** stops its own engine; the process exits 3 only when no folder is left.

## Known limits

- **Stale copies.** A folder shared with notes already in it leaves their copies in the vault on the server, encrypted with the vault's key and never downloaded: deleting them would reach devices that have not heard of the share yet, which would trash the notes before their own share engine took over. The folder takes twice its storage until it is stopped.
- **History** starts again for a note moved into or out of a shared folder.
- **A second of start-up per share** on a phone: each share's key comes from its passphrase through PBKDF2 (600,000 rounds). A key kept in the seal would skip it, if people come to have more than a few shares.
- **An empty shared folder** does not appear on a device that joins later: the folder itself belongs to neither engine.
- **Deleting a shared folder** deletes its notes on every device, the Linux client included, as for any folder (with the same mass-deletion check). The share stays until it is stopped.
- **Not yet**: sharing a folder with another person's vault, and read-only shares for agents.

## Testing

`clients/plugin/src/shares.test.ts` covers ownership, the scoped codec, renames, and seals; `server/tests/server.rs` covers roles, members, the capability check, stopping, and restore; `server/src/export.rs` covers exporting shares. On the [test bench](testing.md), `bun run shares` (and `shares:encrypted`) has A share a folder, B follow without a link, and C join only that folder, then checks edits in every direction, notes moved across the folder's edge, a rename while B is offline, an offline start, one link for two folders in one process, an older device being refused, and stopping a share.
