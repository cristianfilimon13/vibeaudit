/**
 * The password reset CLI as the owner runs it: a real process, a real
 * Postgres, a real Redis. Ten wrong passwords lock an email for 15 minutes; the
 * reset must clear that count, so the owner can sign in at once. The reset opens
 * Redis connections to do it, and an open connection keeps a Node process
 * running after its work is done: each case also checks that the process ends
 * on its own, with Redis up and with Redis down.
 *
 * Each test leaves the `users` table as it found it: the first-account rule
 * counts every row.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";

import bcrypt from "bcryptjs";
import IORedis from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { dbClient } from "../setup";

const ROOT = path.resolve(__dirname, "../../..");

// The dev Redis of docker compose (docker-compose.override.yml): no password.
const REDIS_URL = "redis://127.0.0.1:6382";
// Nothing listens on port 1: every connection is refused.
const UNREACHABLE_REDIS_URL = "redis://127.0.0.1:1";

const EMAIL_DOMAIN = "@set-password-unlock.test";
const EMAIL = `owner${EMAIL_DOMAIN}`;
const OLD_PASSWORD = "old-password-1";
const NEW_PASSWORD = "new-password-1";

// Above this the process did not end on its own.
const EXIT_DEADLINE_MS = 15_000;
// A process still running here is killed, so a hang fails the case instead of
// the whole run. npx starts tsx, which starts node: the kill goes to the whole
// process group, or the script itself would outlive the test.
const KILL_AFTER_MS = 20_000;

// The key countLoginAttempt writes (attemptsKey in src/lib/auth/login-attempts.ts).
const attemptsKey = `rl:login:${createHash("sha256").update(EMAIL).digest("hex")}`;

interface CliResult {
  code: number | null;
  elapsedMs: number;
  stdout: string;
  stderr: string;
}

/** `npx tsx scripts/set-password.ts --email <email>`, the password piped on stdin. */
function runSetPassword(redisUrl: string): Promise<CliResult> {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required for tests/db");

  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn("npx", ["tsx", "scripts/set-password.ts", "--email", EMAIL], {
      cwd: ROOT,
      // A clean env: only the test database and the Redis under test. The script
      // loads dotenv; the missing file keeps a local .env out of the case.
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DATABASE_URL: databaseUrl,
        REDIS_URL: redisUrl,
        LOG_LEVEL: "info",
        DOTENV_CONFIG_PATH: path.join(ROOT, ".env.nonexistent"),
      },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });

    const killer = setTimeout(() => {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    }, KILL_AFTER_MS);
    child.on("error", (error) => {
      clearTimeout(killer);
      reject(error);
    });
    let exit: { code: number | null; elapsedMs: number } | null = null;
    child.on("exit", (code) => {
      clearTimeout(killer);
      exit = { code, elapsedMs: Date.now() - started };
    });
    // After "exit", once the output streams are drained.
    child.on("close", () => {
      if (!exit) {
        reject(new Error("set-password closed its output before it exited"));
        return;
      }
      resolve({ ...exit, stdout, stderr });
    });

    child.stdin.end(`${NEW_PASSWORD}\n`);
  });
}

async function storedPassword(): Promise<string | null> {
  const user = await dbClient.user.findUniqueOrThrow({
    where: { email: EMAIL },
    select: { password: true },
  });
  return user.password;
}

describe("scripts/set-password unlocks the email and ends (real process)", () => {
  let redis: IORedis;

  beforeAll(() => {
    redis = new IORedis(REDIS_URL, { maxRetriesPerRequest: 1 });
  });

  beforeEach(async () => {
    await dbClient.user.create({
      data: {
        email: EMAIL,
        name: "Owner",
        password: await bcrypt.hash(OLD_PASSWORD, 4),
        emailVerified: new Date(),
      },
    });
  });

  afterEach(async () => {
    await redis.del(attemptsKey);
    await dbClient.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  });

  afterAll(async () => {
    await redis.quit();
  });

  it("clears the attempt count of the email and exits 0 on its own, with Redis up", async () => {
    // The email is locked: 11 attempts in the window, one over the limit.
    await redis.set(attemptsKey, "11", "PX", 15 * 60 * 1000);

    const result = await runSetPassword(REDIS_URL);

    expect(result.code, result.stderr).toBe(0);
    expect(result.elapsedMs).toBeLessThan(EXIT_DEADLINE_MS);
    expect(Number((await redis.get(attemptsKey)) ?? 0)).toBe(0);
    expect(await bcrypt.compare(NEW_PASSWORD, (await storedPassword()) ?? "")).toBe(true);
    expect(result.stdout).toContain(`Password updated for ${EMAIL}.`);
  }, 30_000);

  it("sets the password, warns on stderr and exits 0 on its own, with Redis down", async () => {
    const result = await runSetPassword(UNREACHABLE_REDIS_URL);

    expect(result.code, result.stderr).toBe(0);
    expect(result.elapsedMs).toBeLessThan(EXIT_DEADLINE_MS);
    expect(await bcrypt.compare(NEW_PASSWORD, (await storedPassword()) ?? "")).toBe(true);
    expect(result.stdout).toContain(`Password updated for ${EMAIL}.`);
    // The count could not be cleared: the CLI says so, it is not hidden.
    expect(result.stderr).toContain(
      `Could not reset the sign-in attempt limit for ${EMAIL}: Redis did not answer.`
    );
    // The output reads as a warning, not a crash.
    expect(result.stderr).not.toContain("Unhandled error event");
  }, 30_000);
});
