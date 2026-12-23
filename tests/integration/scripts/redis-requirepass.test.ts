// @vitest-environment node
/**
 * The command of the redis service in docker-compose.prod.services.yml runs
 * here in `sh`, the way the container runs it after Compose reads the file:
 * `$$` becomes `$`. `docker-entrypoint.sh` is a stub on PATH that prints its
 * arguments and the config that Redis would read on stdin, so no Redis runs.
 * The environment is only PATH, TMPDIR and the password.
 *
 * Redis reads a double-quoted config value with C-style escapes: `\"`, `\\`
 * and `\xHH`. The command must escape the password for that parser, and must
 * refuse a password that would not fit on one config line.
 */
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const REPO = resolve(__dirname, "../../..");

/** The shell script of the redis service, as the container's `sh -c` gets it. */
function redisScript(): string {
  const stack = parseYaml(readFileSync(join(REPO, "docker-compose.prod.services.yml"), "utf8")) as {
    services: { redis: { command?: string[] } };
  };
  const [shell, flag, script] = stack.services.redis.command ?? [];
  if (shell !== "sh" || flag !== "-c" || typeof script !== "string") {
    throw new Error("the redis command is not [sh, -c, <script>]");
  }
  // Compose interpolates a single `$`; the script must not leave one to it.
  if (/\$(?!\$)/.test(script.replace(/\$\$/g, ""))) throw new Error("the redis script has a `$` for compose");
  return script.replace(/\$\$/g, "$");
}

let dir: string;
let stubBin: string;
let tmp: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibeaudit-redis-requirepass-"));
  stubBin = join(dir, "bin");
  tmp = join(dir, "tmp");
  mkdirSync(stubBin);
  mkdirSync(tmp);
  const entrypoint = join(stubBin, "docker-entrypoint.sh");
  await writeFile(
    entrypoint,
    ["#!/bin/sh", "printf 'argv:'", "printf ' %s' \"$@\"", "printf '\\n'", "cat", ""].join("\n")
  );
  await chmod(entrypoint, 0o755);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * Runs the script in `sh`. `prelude` runs first in the same shell, so it can
 * replace a builtin with a function; `bin` goes first on PATH.
 */
function run(password: string, { prelude = "", bin = stubBin }: { prelude?: string; bin?: string } = {}) {
  return spawnSync("sh", ["-c", `${prelude}\n${redisScript()}`], {
    env: { PATH: `${bin}:${stubBin}:/usr/bin:/bin`, TMPDIR: tmp, REDISCLI_AUTH: password },
    encoding: "utf8",
  });
}

describe("redis service command", () => {
  it.each([
    ["a plain password", "s3cret-Value_1", 'requirepass "s3cret-Value_1"'],
    ["a double quote and a backslash", 'a"b\\c', 'requirepass "a\\"b\\\\c"'],
    ["a backslash that would read as a hex escape", "\\x41", 'requirepass "\\\\x41"'],
    ["spaces, a dollar sign and a single quote", "p a$x 'q'", "requirepass \"p a$x 'q'\""],
  ])("starts redis-server with stdin config, and escapes %s", async (_label, password, line) => {
    const result = run(password);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`argv: redis-server -\n${line}\n`);
    // The config file is deleted once it is open.
    expect(await readdir(tmp)).toEqual([]);
  });

  it("refuses a password with a line break, and starts nothing", async () => {
    const result = run("first\nrequirepass second");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("REDIS_PASSWORD has a line break");
    expect(result.stdout).toBe("");
    expect(await readdir(tmp)).toEqual([]);
  });

  it("writes the password line when printf fails, because no pipe can hide the failure", async () => {
    // `set -e` sees the exit code of the last command of a pipe only. A config
    // built as `printf … | sed …` would be empty here, and Redis would start
    // with no password.
    const result = run("s3cret-Value_1", { prelude: "printf() { return 73; }" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('argv: redis-server -\nrequirepass "s3cret-Value_1"\n');
    expect(await readdir(tmp)).toEqual([]);
  });

  it("starts nothing when sed fails", async () => {
    const failing = join(dir, "failing-bin");
    mkdirSync(failing);
    await writeFile(join(failing, "sed"), "#!/bin/sh\ncat > /dev/null\nexit 3\n");
    await chmod(join(failing, "sed"), 0o755);
    const result = run("s3cret-Value_1", { bin: failing });
    expect(result.status).toBe(3);
    expect(result.stdout).toBe("");
  });

  it("refuses an empty password, and starts nothing", () => {
    const result = run("");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("REDISCLI_AUTH is empty");
    expect(result.stdout).toBe("");
  });
});
