// Runs every suite: side by side, one per pair of devices that is up (three with
// `docker compose --profile parallel up -d`), then the restore drill on its own, since it restarts the server.
// Usage: node scripts/all.ts [--seeds 1,2,3,5]
import { spawn } from "node:child_process";
import { compose } from "./bench.ts";

const seedsAt = process.argv.indexOf("--seeds");
const seeds = (seedsAt > 0 ? process.argv[seedsAt + 1] : "1,2,3,5").split(",");
// Longest first, so the lanes finish together.
const jobs = [["sync.ts"], ["sync.ts", "--encrypted"], ...seeds.map((seed) => ["fuzz.ts", "--seed", seed]), ["cli.ts"], ["cli.ts", "--encrypted"], ["shares.ts"], ["shares.ts", "--encrypted"]];

const running = compose("ps", "--services", "--status", "running").split("\n");
const lanes = [1, 2, 3].filter((lane) => ["obsidian-a", "obsidian-b", "cli"].every((service) => running.includes(lane === 1 ? service : `${service}${lane}`)));
if (lanes.length === 0) throw new Error("no pair of devices is up: docker compose up -d");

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
