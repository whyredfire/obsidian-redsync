import { spawn } from "node:child_process";
import { once } from "node:events";

import { compose } from "./bench.ts";

const seedsAt = process.argv.indexOf("--seeds");
const seeds = (seedsAt > 0 ? process.argv[seedsAt + 1] : "1,2,3,5").split(",");

const jobsLongestFirst = [
  ["sync.ts"],
  ["sync.ts", "--encrypted"],
  ...seeds.map((seed) => ["fuzz.ts", "--seed", seed]),
  ["cli.ts"],
  ["cli.ts", "--encrypted"],
  ["shares.ts"],
  ["shares.ts", "--encrypted"],
];

const running = compose("ps", "--services", "--status", "running").split("\n");

const lanes = [1, 2, 3].filter((lane) =>
  ["obsidian-a", "obsidian-b", "cli"].every((service) =>
    running.includes(lane === 1 ? service : `${service}${lane}`)
  )
);

if (lanes.length === 0) {
  throw new Error("no pair of devices is up: docker compose up -d");
}

const failed: string[] = [];
const started = Date.now();

const runScriptWithOutputInOnePiece = async (args: string[], lane: number) => {
  const name = args.join(" ").replace(".ts", "");
  const begun = Date.now();

  const child = spawn("node", [`scripts/${args[0]}`, ...args.slice(1)], {
    env: { ...process.env, LANE: String(lane) },
  });

  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));

  const [code] = await once(child, "close");

  if (code !== 0) {
    failed.push(name);
  }

  console.log(
    `\n=== ${name} (lane ${lane}, ${Math.round((Date.now() - begun) / 1000)} s): ${code === 0 ? "passed" : "FAILED"}\n${output.trimEnd()}`
  );
};

console.log(
  `${jobsLongestFirst.length} suites on ${lanes.length} pair(s) of devices, then the drill.`
);

const queue = [...jobsLongestFirst];

await Promise.all(
  lanes.map(async (lane) => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      // oxlint-disable-next-line no-await-in-loop -- a lane runs one suite at a time on its pair of devices
      await runScriptWithOutputInOnePiece(job, lane);
    }
  })
);

await runScriptWithOutputInOnePiece(["drill.ts"], lanes[0]);

console.log(
  `\n${failed.length === 0 ? "All suites passed" : `Failed: ${failed.join(", ")}`} (${Math.round((Date.now() - started) / 1000)} s).`
);

process.exit(failed.length === 0 ? 0 : 1);
