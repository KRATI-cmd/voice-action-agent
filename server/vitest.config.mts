import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // The default pools crash on this setup ("Cannot read properties of undefined (reading 'config')");
    // vmThreads runs the suite correctly.
    pool: "vmThreads",
    // Keep tests hermetic and quiet: no session file on disk, no log output.
    env: { SESSION_STORE_PATH: "", CONTACTS_PATH: "", JOB_CRITERIA_PATH: "", LOG_LEVEL: "silent" },
  },
});
