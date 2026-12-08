import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { useRunTmp } from "./scripts/run-tmp.mjs";

// One temp folder for each run: TMPDIR of the run and of its workers points into it, and the folder
// goes at the end of the run (also after a failure or a signal). See scripts/run-tmp.mjs.
useRunTmp("vt-");

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    setupFiles: [fileURLToPath(new URL("./vitest.setup.ts", import.meta.url))],
    include: ["server/**/*.test.ts", "src/**/*.test.ts", "bin/**/*.test.ts", "scripts/release/**/*.test.ts", "scripts/local-test/*.test.ts"],
  },
});
