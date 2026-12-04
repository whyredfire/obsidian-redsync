// Runs every suite: side by side, one per pair of devices that is up (three with
// `docker compose --profile parallel up -d`), then the restore drill on its own, since it restarts the server.
// Usage: node scripts/all.ts [--seeds 1,2,3,5]
import { spawn } from "node:child_process";
import { compose, DEVTOOLS } from "./bench.ts";

const seedsAt = process.argv.indexOf("--seeds");
const seeds = (seedsAt > 0 ? process.argv[seedsAt + 1] : "1,2,3,5").split(",");
// Longest first, so the lanes finish together.
const jobs = [["sync.ts"], ["sync.ts", "--encrypted"], ...seeds.map((seed) => ["fuzz.ts", "--seed", seed])];

const running = compose("ps", "--services", "--status", "running").split("\n");
const lanes = [1, 2, 3].filter((lane) => running.includes(lane === 1 ? "obsidian-a" : `obsidian-a${lane}`) && running.includes(lane === 1 ? "obsidian-b" : `obsidian-b${lane}`));
if (lanes.length === 0) throw new Error("no pair of devices is up: docker compose up -d");
// A port forwarded to the wrong container (seen once with OrbStack) would make two lanes drive one device.
const ports = lanes.flatMap((lane) => [DEVTOOLS.a, DEVTOOLS.b].map((port) => port + 20 * (lane - 1)));
const browsers = await Promise.all(ports.map(async (port) => ((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl.split("/").at(-1)));
if (new Set(browsers).size !== browsers.length) {
    throw new Error(`two DevTools ports reach the same device (${ports.join(", ")}): docker compose --profile parallel up -d --force-recreate`);
}

const failed: string[] = [];
const started = Date.now();

/** Runs one script on a lane; its output is printed in one piece when it ends, so lanes do not interleave. */
function runScript(args: string[], lane: number): Promise<void> {
    const name = args.join(" ").replace(".ts", "");
    const begun = Date.now();
    return new Promise((resolve) => {
        const child = spawn("node", [`scripts/${args[0]}`, ...args.slice(1)], { env: { ...process.env, LANE: String(lane) } });
        let output = "";
        child.stdout.on("data", (data) => (output += data));
        child.stderr.on("data", (data) => (output += data));
        child.on("close", (code) => {
            if (code !== 0) failed.push(name);
            console.log(`\n=== ${name} (lane ${lane}, ${Math.round((Date.now() - begun) / 1000)} s): ${code === 0 ? "passed" : "FAILED"}\n${output.trimEnd()}`);
            resolve();
        });
    });
}

console.log(`${jobs.length} suites on ${lanes.length} pair(s) of devices, then the drill.`);
const queue = [...jobs];
await Promise.all(
    lanes.map(async (lane) => {
        for (let job = queue.shift(); job; job = queue.shift()) await runScript(job, lane);
    }),
);
await runScript(["drill.ts"], lanes[0]);

console.log(`\n${failed.length === 0 ? "All suites passed" : `Failed: ${failed.join(", ")}`} (${Math.round((Date.now() - started) / 1000)} s).`);
process.exit(failed.length === 0 ? 0 : 1);
