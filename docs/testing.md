# Test bench

Unit tests cover merging, encryption, and the server, but most bugs in synchronisation showed only with real devices: Obsidian's own file handling, editors open on both sides, networks dropping. The test bench in `clients/testbench/` runs them in containers.

Test only there. Never drive the Obsidian app on your own computer.

## What runs

| Service | What it is | Address |
| --- | --- | --- |
| `server` | The server, built from `server/`, with a folder standing in for R2 and a 2 MB file limit | http://localhost:47380 |
| `obsidian-a` | Device A: Obsidian with the plug-in from `clients/plugin/build` | https://localhost:47381 (DevTools 47391) |
| `obsidian-b` | Device B: its vault is case-insensitive like macOS and Windows, on a casefolded tmpfs (needs Linux 6.13 or later) that is emptied when the container stops | https://localhost:47382 (DevTools 47392) |
| `cli` | Device C: the Linux client from `clients/cli/build`, without Obsidian | `docker compose exec cli …` |

Open the device addresses in a browser to watch the tests. B and C reach the server through their own network, so a script can cut it to take them offline.

The `parallel` profile adds two more lanes, each with its own A, B, and C: lane 2 on ports 20 higher, lane 3 on ports 40 higher (services `obsidian-a2`, `cli2`, and so on). Every script uses lane 1 unless `LANE` says otherwise.

## Running the suites

```sh
cd clients && bun install && bun run --cwd plugin build && bun run --cwd cli build && cd testbench
docker compose up -d --build

bun run smoke              # new containers: enables Red Sync on both devices
bun run sync               # A and B: files, folders, renames, edits while typing, offline, conflicts, limits, …
bun run sync:encrypted     # the same, set up through the dialogues with end-to-end encryption
bun run fuzz -- --seed 7   # random use of A and B with network loss; --safe: no renames or deletions, and no line is lost
bun run drill              # the server loses its database and is restored from a snapshot
bun run cli                # A and the Linux client C (cli:encrypted: with encryption)
bun run shares             # shared folders: A shares, B follows, C joins only the folder (shares:encrypted)

docker compose --profile parallel up -d && bun run all   # everything, side by side on three lanes (about 3 minutes)
```

`bun run all` runs `sync`, `sync --encrypted`, fuzz seeds 1, 2, 3, and 5 (`--seeds 1,4` for others), both client suites, and both shared-folder suites, longest first, then the drill on its own, since it restarts the server. Each suite's output is printed in one piece when it ends.

A fuzz failure prints its seed; run it again with that seed to repeat the same steps.

### The Linux client on x64

The client container runs the binary for the host's processor. To run the suite against the x64 build on an arm64 Mac (emulated):

```sh
CLI_PLATFORM=linux/amd64 docker compose up -d --force-recreate cli && bun run cli
docker compose up -d --force-recreate cli   # back to the host's processor
```

## Writing checks

Scripts drive Obsidian over the Chrome DevTools Protocol with Playwright (`scripts/bench.ts`): `run(page, body)` runs code in Obsidian with `app` and `plugin` in scope, `read` and `snapshot` show what a device holds. The client suite drives C with `docker compose exec`.

Each check waits for its condition and prints PASS, SLOW (later than its limit, usually 3 s), or FAIL (not within 60 s). Keep checks independent of timing where possible, and reset what a check changes (a network cut, a replaced method) so that an interrupted run cannot leave a device broken for the next one.

## When something is wrong

- **Every check after one fails waits its full minute.** Look at the first failure; the rest usually follow from it.
- **"port … reaches another container"**: The container runtime sometimes forwards a port to the wrong container, so two lanes would drive one device. Run the command the error gives (`docker compose --profile parallel up -d --force-recreate <service>`).
- **Two runs at once** on the same lane interfere: stop the older one first.
- **Device logs**: with 'Detailed log' on, `run(page, "return plugin.logLines")`; for C, `docker compose exec cli cat /tmp/watch.log`. The server logs every commit and change: `docker compose logs server`.
