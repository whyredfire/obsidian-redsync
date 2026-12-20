import path from "node:path";

const obsidian: Bun.BunPlugin = {
  name: "obsidian",
  setup(build) {
    build.onResolve({ filter: /^obsidian$/u }, () => ({
      path: path.resolve(import.meta.dir, "src/obsidian.ts"),
    }));
  },
};

const name = `redsync-linux-${process.arch}`;

const result = await Bun.build({
  entrypoints: [path.resolve(import.meta.dir, "src/main.ts")],
  compile: {
    // SAFETY: build.ts only runs on Linux x64 or arm64, both of which Bun compiles for.
    target: `bun-linux-${process.arch}` as Bun.Build.CompileTarget,
    aot: true,
    trim: true,
    outfile: path.resolve(import.meta.dir, "build", name),
  },
  format: "esm",
  minify: true,
  sourcemap: "linked",
  plugins: [obsidian],
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }

  process.exit(1);
}

console.log(`build/${name}`);
