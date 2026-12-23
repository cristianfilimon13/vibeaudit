import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

// The worker must fail-fast on a misconfigured production env
// rather than come up half-broken and silently process nothing. We exercise the
// real entry point (scripts/worker.ts) in a subprocess so we observe the actual
// process exit code, not a mocked stand-in.
const ROOT = resolve(__dirname, "../..");
const TSX = resolve(ROOT, "node_modules/.bin/tsx");
const WORKER = resolve(ROOT, "scripts/worker.ts");

function runWorker(env: NodeJS.ProcessEnv) {
  return spawnSync(TSX, [WORKER], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 20_000,
    // Start from a clean slate so the parent's vars don't satisfy the prod
    // checks. Each test also points dotenv at a missing file, so a local .env
    // cannot fill the gap the test leaves.
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...env,
    },
  });
}

describe("worker fail-fast (scripts/worker.ts)", () => {
  it("exits non-zero on an invalid production env (REDIS_PASSWORD missing)", () => {
    const result = runWorker({
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://test@localhost/test",
      AUTH_SECRET: "a-sufficiently-long-test-auth-secret-value",
      // Every other production rule is met, so REDIS_PASSWORD is the only gap.
      AUTH_URL: "http://localhost:3135",
      QUEUE_SIGNING_SECRET: "a-test-queue-signing-secret-of-32-plus-chars",
      // A plaintext REDIS_URL is valid in production, but REDIS_PASSWORD is
      // required: a deterministic validation failure that never connects.
      REDIS_URL: "redis://localhost:6382",
      DOTENV_CONFIG_PATH: resolve(ROOT, ".env.nonexistent"),
    });

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull(); // null = killed by timeout (would mean it hung instead of failing fast)
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("REDIS_PASSWORD is required in production");
    expect(output).not.toMatch(/AUTH_URL is required|QUEUE_SIGNING_SECRET is required/);
  }, 25_000);

  it("exits non-zero in production when REDIS_URL is missing entirely", () => {
    const result = runWorker({
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://test@localhost/test",
      AUTH_SECRET: "a-sufficiently-long-test-auth-secret-value",
      // No REDIS_URL — required in production.
      DOTENV_CONFIG_PATH: resolve(ROOT, ".env.nonexistent"),
    });

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
  }, 25_000);
});
