// @vitest-environment node
/**
 * The copy deadline kills a git process that hangs. The deadline test
 * in `fs-working-copy-failures.test.ts` uses a 1 ms deadline on a fast clone:
 * it proves the error, not the kill, because the clone ends on its own. Here a
 * `git` stub on PATH ignores SIGINT and hangs on either the ref probe or
 * clone, so only the deadline can stop the copy.
 */
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));

import { getFsWorkingCopyPath, materializeFsWorkingCopy } from "@/lib/repo/fs-working-copy";
import { scrubProcessEnv } from "../../scrubbed-env";


/**
 * The scrubbed test env, isolated from any git config: no signing, no hooks,
 * a fixed identity. Read at call time, so it never holds the host env.
 */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" }).trim();
}

/** Signal 0 checks that the process exists, and sends nothing. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const HANG_SECONDS = 12;
let root: string;
let stubBin: string;
let restoreEnv: () => Promise<void>;
/** PATH as the scrubbed env has it: the stub goes in front of it for one call. */
let savedPath: string | undefined;
let pidFile: string;

beforeAll(async () => {
  // Git runs as a child process here (the test's own commands and Git in
  // the copy code): it gets no host credential, no host git config or hook, and
  // no GIT_DIR from a hook. The restore puts back every variable the test set.
  restoreEnv = await scrubProcessEnv();
  savedPath = process.env.PATH;
  root = await mkdtemp(join(tmpdir(), "vibeaudit-fs-kill-"));
  process.env.CLONE_BASE_DIR = join(root, "clones");
  // Every copy checks the allowed filesystem root again: the source lives under `root`.
  vi.stubEnv("FS_PROJECT_ROOT", root);
  vi.stubEnv("ALLOW_FILESYSTEM_PROJECTS", "true");
  stubBin = join(root, "bin");
  pidFile = join(root, "clone.pid");
  await mkdir(stubBin);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  // `exec` swaps the shell for `sleep`: the pid in the file is the process the
  // deadline has to kill.
  await writeFile(
    join(stubBin, "git"),
    [
      "#!/bin/sh",
      `hang_on=$(cat "${root}/hang-on")`,
      'for arg in "$@"; do',
      '  if [ "$arg" = "$hang_on" ]; then',
      "    trap '' INT",
      `    echo $$ > "${pidFile}"`,
      `    exec sleep ${HANG_SECONDS}`,
      "  fi",
      "done",
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n")
  );
  await chmod(join(stubBin, "git"), 0o755);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await restoreEnv();
  await rm(root, { recursive: true, force: true });
});

describe("materializeFsWorkingCopy — a git command that hangs", () => {
  it.each(["clone", "for-each-ref", "config"])(
    "kills %s at the deadline and leaves no git process behind",
    async (command) => {
      const src = join(root, command);
      await mkdir(src);
      git(src, "init", "-q", "-b", "main");
      await writeFile(join(src, "a.ts"), "export const a = 1;\n");
      git(src, "add", "a.ts");
      git(src, "commit", "-q", "-m", "initial");
      const projectId = `proj-hang-${command}`;
      await writeFile(join(root, "hang-on"), command);
      await rm(pidFile, { force: true });

      process.env.PATH = `${stubBin}:${savedPath}`;
      const started = Date.now();
      const error = await materializeFsWorkingCopy(
        { projectId, sourcePath: src, branch: "main" },
        { deadlineMs: 1_000 }
      ).catch((caught: unknown) => caught);
      const elapsed = Date.now() - started;
      process.env.PATH = savedPath;

      expect(error).toMatchObject({ code: "copy_failed" });
      expect(String(error)).toMatch(/deadline/);
      // The command hangs for 12 s. Only the kill returns this early.
      expect(elapsed).toBeLessThan(HANG_SECONDS * 1_000 / 2);

      const pid = Number((await readFile(pidFile, "utf8")).trim());
      await expect.poll(() => isAlive(pid), { timeout: 2_000 }).toBe(false);
      expect(await readFile(getFsWorkingCopyPath(projectId)).catch(() => null)).toBeNull();
    },
    30_000
  );
});
