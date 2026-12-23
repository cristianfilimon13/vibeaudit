import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A test that runs a real program (git, the graph CLI, a fake binary) hands it
 * process.env. The developer's shell can hold credentials, a GIT_DIR from a
 * hook, or a global git config: none of that may reach the child.
 *
 * scrubProcessEnv keeps only the test runner's own keys, sets the variables
 * the app requires to fixed test values (never the host's), gives the test a
 * private, empty HOME, and returns the function that puts the env back. Call
 * it before any vi.stubEnv, and call the restore after vi.unstubAllEnvs.
 */

/** The runner's keys: none of them holds a credential. */
const RUNNER_KEYS = new Set([
  "PATH",
  "TMPDIR",
  "NODE_ENV",
  "TEST",
  "VITEST",
  "VITEST_MODE",
  "VITEST_POOL_ID",
  "VITEST_WORKER_ID",
]);

/** What validateEnv() requires, as fixed test values (the baseline of tests/setup.ts). */
export const TEST_APP_ENV = {
  DATABASE_URL: "postgresql://test:test@localhost:5432/test",
  AUTH_SECRET: "test-auth-secret-at-least-32-chars-long",
  QUEUE_SIGNING_ENFORCE: "false",
} as const;

export async function scrubProcessEnv(): Promise<() => Promise<void>> {
  const snapshot = { ...process.env };
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "vibeaudit-test-home-"));

  for (const key of Object.keys(process.env)) {
    if (!RUNNER_KEYS.has(key)) delete process.env[key];
  }
  Object.assign(process.env, TEST_APP_ENV);
  process.env.HOME = home;
  process.env.LANG = "C.UTF-8";
  process.env.GIT_CONFIG_NOSYSTEM = "1";

  return async () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in snapshot)) delete process.env[key];
    }
    Object.assign(process.env, snapshot);
    await fs.rm(home, { recursive: true, force: true });
  };
}
