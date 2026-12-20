// Builds the Linux client for the processor it runs on: build/redsync-linux-x64 or build/redsync-linux-arm64, with Bun inside.
// Compiled to machine code (aot) without the Bun APIs it never calls (trim): under half the size. aot cannot cross-compile,
// so the release builds each processor on a runner of its own. Needs Bun 1.5.
// The shared code imports "obsidian"; here that is src/obsidian.ts.
import { resolve } from "node:path";

const obsidian: Bun.BunPlugin = {
    name: "obsidian",
    setup(build) {
        build.onResolve({ filter: /^obsidian$/ }, () => ({ path: resolve(import.meta.dir, "src/obsidian.ts") }));
    },
};

const name = `redsync-linux-${process.arch}`;
const result = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "src/main.ts")],
    compile: { target: `bun-linux-${process.arch}` as Bun.Build.CompileTarget, aot: true, trim: true, outfile: resolve(import.meta.dir, "build", name) },
    format: "esm",
    minify: true,
    sourcemap: "linked",
    plugins: [obsidian],
});
if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
}
console.log(`build/${name}`);
