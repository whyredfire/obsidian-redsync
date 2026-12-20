import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";

import landmines from "./oxlint.landmines.ts";

export default defineConfig({
  env: core.env,
  extends: [core, landmines, antiSlop],
  ignorePatterns: [
    ...core.ignorePatterns,
    "**/*.{js,mjs,cjs,jsx,tsx}",
    "shared/src/protocol/**",
  ],
  jsPlugins: landmines.jsPlugins,
});
