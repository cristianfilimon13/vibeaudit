// @vitest-environment node
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { scrubProcessEnv, TEST_APP_ENV } from "../scrubbed-env";

// The code under test spawns its programs with process.env, as git and the
// graph CLI do. This child does the same, so it sees what they would see.
async function childEnv(): Promise<Record<string, string>> {
  const { stdout } = await promisify(execFile)("env", []);
  return Object.fromEntries(
    stdout
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
  );
}

describe("scrubProcessEnv", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("hands a child process no credential and a private, empty HOME", async () => {
    vi.stubEnv("VIBEAUDIT_CANARY_TOKEN", "canary-secret");
    vi.stubEnv("GITHUB_TOKEN", "ghp_canary");
    vi.stubEnv("TEST_API_TOKEN", "canary-test-token");
    vi.stubEnv("DATABASE_URL", "postgresql://host_user:host-password@db.internal:5432/prod");
    vi.stubEnv("AUTH_SECRET", "host-auth-secret-that-must-not-reach-a-child");
    const restore = await scrubProcessEnv();
    let env: Record<string, string>;
    try {
      env = await childEnv();
      await expect(fs.readdir(env.HOME)).resolves.toEqual([]);
    } finally {
      await restore();
    }

    expect(env.VIBEAUDIT_CANARY_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.TEST_API_TOKEN).toBeUndefined();
    // The app's required variables are fixed test values, never the host's.
    expect(env.DATABASE_URL).toBe(TEST_APP_ENV.DATABASE_URL);
    expect(env.AUTH_SECRET).toBe(TEST_APP_ENV.AUTH_SECRET);
    expect(env.QUEUE_SIGNING_ENFORCE).toBe("false");
    expect(env.HOME).toContain("vibeaudit-test-home-");
    expect(env.LANG).toBe("C.UTF-8");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.PATH).toBe(process.env.PATH);
  });

  it("puts the env back and removes the private HOME", async () => {
    vi.stubEnv("VIBEAUDIT_CANARY_TOKEN", "canary-secret");
    const before = { ...process.env };
    const restore = await scrubProcessEnv();
    const home = process.env.HOME as string;

    await restore();

    expect(process.env).toEqual(before);
    await expect(fs.access(home)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
