# Red Sync

[![Release](https://img.shields.io/github/v/release/whyredfire/obsidian-redsync)](https://github.com/whyredfire/obsidian-redsync/releases/latest)
[![Licence: MIT](https://img.shields.io/github/license/whyredfire/obsidian-redsync)](LICENSE)

Synchronise your Obsidian vaults between your own devices, through a small server you host yourself.

Red Sync is a self-hosted alternative to a sync subscription. Changes appear on your other devices within a second or two, even in a note open on both. A family can share one server, with each person's vaults kept apart and, if they like, end-to-end encrypted so that not even the server's owner can read them.

## Features

- **Live sync**: uploads as you type; edits from other devices arrive in open notes, and your cursor stays with your text.
- **Merges instead of conflicts**: edits to the same note on two devices are combined. When they cannot be, the other version is kept as a conflicted copy, never thrown away.
- **End-to-end encryption**: optional, chosen per vault. File contents, names, and metadata are encrypted on the device.
- **File history**: look at or restore earlier versions of a file: every save from the last hour, then one per 10 minutes of editing, for 30 days.
- **Easy setup for new devices**: scan a QR code; the new device joins with the passphrase, nothing to type.
- **Desktop and mobile**: Windows, macOS, Linux, iOS, and Android.
- **Linux without Obsidian**: a program keeps a folder on a server or a Raspberry Pi in sync, for backups, scripts, or AI agents working with your notes.
- **Shared folders**: give a Linux device, such as a server running AI agents, one folder of your vault and nothing else.
- **Safe by default**: a vault folder that suddenly looks empty is not passed on as hundreds of deletions; files too large for the server stay on the device instead of blocking the rest.
- **Your own storage**: Cloudflare R2 keeps every file and a snapshot of each vault, so a lost server is restored from it, or a vault exported as plain files without any server at all.

## Requirements

- Obsidian 1.13 or later.
- A Red Sync server: your own (see [Hosting the server](#hosting-the-server)), or a family member's with an invite code from them.

## Installation

Install [Red Sync](https://community.obsidian.md/plugins/red-sync) from Obsidian's community plugins: **Settings → Community plugins → Browse**, search for 'Red Sync', then **Install** and **Enable**.

## Getting started

1. **On your first device**: **Settings → Red Sync → Set up sync → Start a new vault**. Enter the server address and your invite code. Leave end-to-end encryption on and choose a passphrase; nobody can recover your notes without it.
2. **On each further device**: on a device already set up, select **Add a device** and scan the QR code with the new device's camera, or open the link on it. The new device joins and downloads the vault on its own; the passphrase travels inside the link, encrypted. The link works once, within 15 minutes.

That is all. The status bar shows 'Synchronised', 'Synchronising', or 'Offline' with how many changes are waiting.

## Usage

- **History**: run **Show this file's history** from the command palette, or select **Red Sync history** in a file's menu. The last hour keeps every save; older history keeps one version per 10 minutes of editing on each device, for 30 days. Each version shows when it was saved and on which device; **Show** opens it, **Restore** puts it back (as a new version, so nothing is lost).
- **Conflicted copies**: when two devices changed the same lines, the newer version stays and the other is saved next to it as 'Note (Conflicted copy 202611241430).md'.
- **Devices**: **Settings → Red Sync** lists your devices and when each was last seen. Disconnect a lost phone there; it stops at once.
- **Pause sync** and **Silence notifications** are per device.

### Limits

- Files up to 100 MB by default (the server's owner can change this). Larger files stay on the device they are on, with one notice.
- Storage per person is set by the server's owner (10 GB by default) and includes 30 days of history. **Settings → Red Sync** shows how much is used.
- Obsidian's settings folder (`.obsidian`) is not synchronised.

## Linux without Obsidian

`redsync` keeps a folder in sync as one more device, with the same merging as the plug-in. Download it from the [latest release](https://github.com/whyredfire/obsidian-redsync/releases/latest) (`redsync-linux-x64`, or `redsync-linux-arm64` for a Raspberry Pi or an ARM server):

```sh
curl -Lo redsync https://github.com/whyredfire/obsidian-redsync/releases/latest/download/redsync-linux-x64
chmod +x redsync && sudo mv redsync /usr/local/bin/
```

On a device already set up, select **Add a device** and copy the link. Then:

```sh
redsync join '<setup link>' ~/notes   # joins the vault and names this device after the computer (--name to choose)
redsync watch ~/notes                 # keeps the folder in sync until stopped
redsync sync ~/notes                  # or: synchronise once and exit, for scripts and scheduled jobs
```

- For an encrypted vault, the passphrase comes with the link; if it does not, set `REDSYNC_PASSPHRASE` to it.
- To keep it running, use the example service in [`clients/cli/redsync.service`](clients/cli/redsync.service).
- Names starting with a dot (`.git`, `.obsidian`) are not synchronised. The device's own state is in `.redsync`, and files deleted on other devices go to `.trash`.
- `--check-all` does what **Check everything again** does in Obsidian.
- `redsync update` replaces the program with the latest release (`sudo redsync update` when it is in `/usr/local/bin`); restart `redsync watch` afterwards.

### Shared folders, for AI agents

A Linux device can synchronise one folder of your vault without seeing anything else in it, for example a server where AI agents write notes that you read on your phone.

1. In Obsidian, right-click the folder (or select several) and choose **Share with a Linux device**, or use **Settings → Red Sync → Shared folders**. Copy the command it shows.
2. On the Linux device, run it, then keep the folder in sync:

```sh
redsync join '<link>' ~/code/project/notes
redsync watch ~/code/project/notes
```

- Your other Obsidian devices pick up the shared folder by themselves; it stays an ordinary folder of the vault.
- The Linux device gets a key for that folder only: it cannot read the rest of the vault, create setup links, or disconnect devices.
- A link for several folders makes one folder for each; `redsync watch` on the folder above them keeps them all in sync in one process. It also takes several folders: `redsync watch ~/a ~/b`.
- Every Obsidian device must run a version of Red Sync with shared folders before the first folder is shared; settings name any that do not.
- **Stop sharing** disconnects the folder's Linux devices, which keep the notes they have. Moving a note into or out of a shared folder starts its history again.
- Add `.redsync/` to the project's `.gitignore`: it holds the folder's key.

## Troubleshooting

- **Something did not arrive**: **Settings → Red Sync → Check everything again** compares every file with the server and fixes any difference.
- **'Update Red Sync on this device and the server'**: the device and the server run releases that cannot talk to each other. Update both.
- **'Storage on the server is full'**: ask the server's owner for more; your changes stay on the device until then.
- **Asking for help**: turn on **Detailed log** and use Obsidian as usual. It records every change, upload, and connection in `.obsidian/red-sync-debug.log` (up to 8 MB), with file names, the vault's folder, and the server's address replaced by codes, and never any note contents. When something goes wrong, select **Copy detailed log** (or **Copy debug report** for the last 100 lines) and attach it to an issue. Neither holds a passphrase or token.

## FAQ

**Is there a hosted service?** No. You run the server, or use one run by someone you trust.

**Can I turn on encryption later?** No: it is chosen when a vault is created. To encrypt an existing vault, disconnect every device, then select 'Start a new vault' on one of them with a new invite code.

**What if I forget the passphrase?** Any device already set up still works and passes it on through **Add a device**. If every device is lost, encrypted notes cannot be recovered; that is the point of the encryption.

**Does it work alongside Obsidian Sync or another sync tool?** Use one sync tool per vault; two would fight over the same files.

## Hosting the server

On a machine with Docker, an HTTPS reverse proxy, and an R2 bucket with an API token limited to that bucket:

```sh
git clone https://github.com/whyredfire/obsidian-redsync.git && cd obsidian-redsync/deploy
cp .env.example .env    # the R2 details
docker compose up -d    # pulls ghcr.io/whyredfire/obsidian-redsync
```

The server listens on 127.0.0.1:8080. Point your reverse proxy at it with HTTPS, and let it pass WebSocket upgrades (devices keep one open at `/v1/ws`). Litestream copies database changes to R2 every 10 seconds, and restores it on start when the disk is new.

Add people and give each their invite code:

```sh
docker compose exec server redsync-server user add mum --quota 10GB
docker compose exec server redsync-server help    # every command
```

To look into a problem, set `REDSYNC_DEBUG=true` in `.env` and run `docker compose up -d`: the server then also logs every commit, change sent, and file stored (`docker compose logs server`), naming changes by number and never by file name.

### On Kubernetes

The chart in `chart/` runs the server with Litestream as a sidecar, on one pod with a volume (SQLite allows a single writer, so it never runs two):

```sh
kubectl create secret generic redsync-r2 --from-literal=AWS_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com --from-literal=AWS_ACCESS_KEY_ID=… --from-literal=AWS_SECRET_ACCESS_KEY=…
helm install redsync ./chart --set r2.bucket=redsync,r2.existingSecret=redsync-r2
kubectl exec deploy/redsync -c server -- redsync-server user add mum
```

Route HTTPS to the `redsync` Service on port 8080 with your own Ingress, or set `httpRoute.enabled` for a Gateway API route. See `chart/values.yaml` for everything else.

## Backups and recovery

R2 holds every file, its versions from the last 30 days, a snapshot of each vault every 6 hours (kept for 30 days), and (through Litestream) the server's database.

| Lost | Recovery |
| --- | --- |
| The VPS | A new VPS with the same `.env`; `docker compose up -d` restores the database from R2. |
| The database and its R2 copy | `redsync-server restore` rebuilds it from the newest snapshots; devices upload anything newer. |
| The server for good | `REDSYNC_STORE=s3://bucket REDSYNC_PASSPHRASE=… redsync-server export <vault-id> <folder>` writes a vault as plain files (with the `AWS_*` variables for R2). |

## Disclosures

- **Account**: Red Sync needs a Red Sync server, which you host yourself (see [Hosting the server](#hosting-the-server)), and an invite code from that server's owner. There is no hosted service and nothing to pay for.
- **Network use**: the plug-in connects only to the server address you enter, over HTTPS and a WebSocket, to upload and download the vault's files and their history. With end-to-end encryption on, file contents and names are encrypted on the device before they are sent; with it off, the server's owner can read them.
- **Vault access**: to synchronise the vault, the plug-in lists and reads every file in it (the `.obsidian` folder excepted) and writes the changes that come from your other devices.
- **Clipboard**: the plug-in only writes to the clipboard, when you select a copy button (the setup link, the log, the detailed log, or the debug report). It never reads it.
- **Data on the device**: the server's access token and the passphrase are kept in Obsidian's secret storage on each device. With **Detailed log** on, a log without file names or note contents is kept in `.obsidian/red-sync-debug.log`; it stays on the device unless you copy it.
- No telemetry, no advertising, and no access to files outside the vault.

## Development

To build, test, or change Red Sync, see [docs/](docs/README.md).

## Licence

MIT; see [LICENSE](LICENSE).
