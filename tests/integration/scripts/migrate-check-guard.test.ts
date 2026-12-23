// @vitest-environment node
/**
 * scripts/migrate-check.sh drops its database on exit and before it creates
 * it. It runs here with PATH set to a stub directory: `docker`, `psql` and
 * `npx` are stubs that log their argv and their PGPASSWORD, and the other
 * tools the script needs are links to the real binaries. No call reaches a
 * real Postgres. The working directory is a temp dir without `.env`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO = resolve(__dirname, "../../..");
const SCRIPT = join(REPO, "scripts/migrate-check.sh");
const PASSWORD = "pw-test-value";
const DB_CONTAINER = "migrate-check-stub-db";
const REAL_TOOLS = ["date", "grep", "wc"];

type StubCall = { tool: string; pgPassword: string | undefined; args: string[] };

let dir: string;
let stubBin: string;
let callLog: string;

async function writeStub(name: string) {
  const path = join(stubBin, name);
  await writeFile(
    path,
    [
      "#!/bin/sh",
      "{",
      `  printf '%s\\n' '--- ${name}'`,
      '  if [ "${PGPASSWORD+set}" = set ]; then printf \'env PGPASSWORD=%s\\n\' "$PGPASSWORD"; fi',
      "  for arg in \"$@\"; do printf 'arg %s\\n' \"$arg\"; done",
      `} >> '${callLog}'`,
      name === "docker" ? 'if [ "$1" = ps ]; then printf \'%s\\n\' "$DB_CONTAINER"; fi' : "",
      "exit 0",
      "",
    ].join("\n")
  );
  await chmod(path, 0o755);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibeaudit-migrate-check-"));
  stubBin = join(dir, "bin");
  callLog = join(dir, "calls.log");
  execFileSync("mkdir", ["-p", stubBin, join(dir, "home")]);
  for (const tool of REAL_TOOLS) {
    const real = execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
    await symlink(real, join(stubBin, tool));
  }
  await writeStub("docker");
  await writeStub("npx");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function run(extraEnv: Record<string, string> = {}) {
  const result = spawnSync("/bin/bash", [SCRIPT], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: stubBin,
      HOME: join(dir, "home"),
      POSTGRES_PASSWORD: PASSWORD,
      POSTGRES_HOST: "127.0.0.1",
      // A port with no server: a call that slips past the stubs fails to connect.
      POSTGRES_PORT: "1",
      DB_CONTAINER,
      ...extraEnv,
    },
  });
  return { status: result.status, stderr: result.stderr, output: `${result.stdout}${result.stderr}` };
}

function callLogText(): string {
  return existsSync(callLog) ? readFileSync(callLog, "utf8") : "";
}

function stubCalls(): StubCall[] {
  const calls: StubCall[] = [];
  for (const line of callLogText().split("\n")) {
    if (line.startsWith("--- ")) {
      calls.push({ tool: line.slice(4), pgPassword: undefined, args: [] });
    } else if (line.startsWith("env PGPASSWORD=")) {
      calls[calls.length - 1].pgPassword = line.slice("env PGPASSWORD=".length);
    } else if (line.startsWith("arg ")) {
      calls[calls.length - 1].args.push(line.slice(4));
    }
  }
  return calls;
}

describe("migrate-check.sh database name guard", () => {
  beforeEach(async () => {
    await writeStub("psql");
  });

  it("refuses a name without the _migrate_check_ marker before any psql or docker call", () => {
    const result = run({ MIGRATE_CHECK_DB_NAME: "vibeaudit" });

    expect(result.status, result.output).toBe(1);
    expect(result.stderr).toContain("MIGRATE_CHECK_DB_NAME");
    expect(callLogText()).toBe("");
  });

  it("refuses a generated name over 63 bytes, which Postgres would truncate to another name", () => {
    const testDbName = `vibeaudit_test_${"x".repeat(48)}`;
    expect(Buffer.byteLength(testDbName)).toBe(63);

    const result = run({ TEST_DB_NAME: testDbName });

    expect(result.status, result.output).toBe(1);
    expect(result.stderr).toContain("MIGRATE_CHECK_DB_NAME");
    expect(callLogText()).toBe("");
  });
});

describe("migrate-check.sh through docker exec", () => {
  it("passes the password to docker exec through the environment, not argv", () => {
    const result = run();

    expect(result.status, result.output).toBe(0);
    const calls = stubCalls();
    expect(calls.some((call) => call.tool === "psql")).toBe(false);
    const execs = calls.filter((call) => call.tool === "docker" && call.args[0] === "exec");
    expect(execs.length).toBeGreaterThan(0);
    // The default name passes the guard and is the database the script creates.
    expect(execs.flatMap((call) => call.args)).toContainEqual(
      expect.stringMatching(/^CREATE DATABASE "vibeaudit_test_migrate_check_\d+_\d+";$/)
    );
    for (const call of execs) {
      const flag = call.args.indexOf("-e");
      expect(flag, call.args.join(" ")).toBeGreaterThan(0);
      expect(call.args[flag + 1]).toBe("PGPASSWORD");
      expect(call.pgPassword).toBe(PASSWORD);
    }
    for (const call of calls) {
      for (const arg of call.args) {
        expect(arg, `${call.tool} ${call.args.join(" ")}`).not.toContain(PASSWORD);
      }
    }
  });
});
