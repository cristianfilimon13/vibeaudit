import path from "node:path";
import { defineConfig } from "vitest/config";

// Tests that need the REAL pinned Opengrep binary.
// They stay out of `npm run test` and the pre-push hook, where the binary is
// mocked. Run:
//   bash scripts/checklist/install-opengrep.sh
//   npx vitest run -c vitest.checklist-engine.config.ts
//
// The global setup verifies the binary (version + sha256) before any test and
// fails with the install command when it is missing or not the pinned build.

// The wrapper reads OPENGREP_BIN through validateEnv(), which validates the
// whole schema. These defaults support the file-only tests. The compiled
// run in run-e2e.test.ts uses its own client and needs the migrated test DB.
process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test";
process.env.AUTH_SECRET ??= "test-auth-secret-at-least-32-chars-long";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/checklist-engine/**/*.test.ts"],
    globalSetup: ["tests/checklist-engine/global-setup.ts"],
    pool: "forks",
    // Every Opengrep process runs with --jobs 2. Files run one after another so
    // the suite never stacks scans (CLAUDE.md resource rules).
    fileParallelism: false,
    // The first call in a worker unpacks the binary's runtime (~4 s).
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@tests": path.resolve(__dirname, "./tests"),
    },
  },
});
