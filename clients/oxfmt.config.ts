import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    ...ultracite.ignorePatterns,
    "/*",
    "!/shared/",
    "!/plugin/",
    "!/cli/",
    "!/testbench/",
    "!/*.config.ts",
    "**/*.*",
    "!**/*.ts",
    "/shared/src/protocol/",
  ],
});
