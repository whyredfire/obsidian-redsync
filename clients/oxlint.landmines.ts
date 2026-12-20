import { defineConfig } from "oxlint";

// WARNING: ultracite's landmines preset loads entrypoints @interfere/landmines dropped in 0.2, so its rules are kept here on the single plugin
export default defineConfig({
  jsPlugins: [{ name: "landmines", specifier: "@interfere/landmines" }],
  rules: {
    "landmines/colocated-tests": "error",
    "landmines/no-comments": ["error", { allow: ["WARNING", "SAFETY"] }],
    "landmines/no-explicit-return-types": "error",
    "landmines/no-fixed-sleep": "error",
    "landmines/no-flake-masking": "error",
    "landmines/no-test-doubles": "error",
    "landmines/no-unsignaled-poll": "error",
    "landmines/package-exports": "error",
    "landmines/strict-msw": "error",
    "landmines/test-file-names": "error",
  },
});
