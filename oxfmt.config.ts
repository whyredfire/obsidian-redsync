import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    ...ultracite.ignorePatterns,
    "/*",
    "!/plugin/",
    "!/cli/",
    "!/testbench/",
    "!/*.config.ts",
    "**/*.*",
    "!**/*.ts",
    "/plugin/src/protocol/",
  ],
});
