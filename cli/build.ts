// Builds the Linux client: one executable per processor, with Bun inside. bun build.ts [--host]
// The shared code imports "obsidian"; here that is src/obsidian.ts.
import { resolve } from "node:path";

const obsidian: Bun.BunPlugin = {
    name: "obsidian",
    setup(build) {
        build.onResolve({ filter: /^obsidian$/ }, () => ({ path: resolve(import.meta.dir, "src/obsidian.ts") }));
    },
};

const targets = process.argv.includes("--host") ? [["bun", "redsync"]] : [["bun-linux-x64", "redsync-linux-x64"], ["bun-linux-arm64", "redsync-linux-arm64"]];
for (const [target, name] of targets) {
    const result = await Bun.build({
        entrypoints: [resolve(import.meta.dir, "src/main.ts")],
        compile: { target: target as Bun.Build.CompileTarget, outfile: resolve(import.meta.dir, "build", name) },
        format: "esm",
        minify: true,
        bytecode: true,
        sourcemap: "linked",
        plugins: [obsidian],
    });
    if (!result.success) {
        for (const log of result.logs) console.error(log);
        process.exit(1);
    }
    console.log(`build/${name}`);
}
