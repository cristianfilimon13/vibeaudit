// @vitest-environment node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CLI_KILL_GRACE_MS } from "@/lib/audit/cancellation";
import { buildContext } from "@/lib/audit/context-builder";
import { runGitInGroup } from "@/lib/github/git-process";
import { fetchLatest } from "@/lib/github/repo-manager";
import { scrubProcessEnv } from "../../scrubbed-env";
import { isAlive, killIfAlive, readPidFile, waitUntil } from "../audit/fixtures/process-helpers";

let restore: () => Promise<void>;
let dir: string;

beforeEach(async () => {
  restore = await scrubProcessEnv();
  dir = await mkdtemp(join(tmpdir(), "git-process-"));
  vi.stubEnv("CLONE_BASE_DIR", dir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await restore();
  await rm(dir, { recursive: true, force: true });
});

it("waits for a checkout hook's writer after git and every pipe have closed", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--allow-empty", "-qm", "empty");
  const hook = join(dir, ".git", "hooks", "post-checkout");
  await writeFile(hook, [
    "#!/bin/sh",
    "echo $PPID > leader.pid",
    `sh -c 'trap "" TERM; echo $$ > tool.pid; while true; do echo write >> log; sleep .05; done' </dev/null >/dev/null 2>&1 &`,
    "",
  ].join("\n"), { mode: 0o755 });
  const controller = new AbortController();
  const pending = buildContext(dir, "SECURITY", "main", { signal: controller.signal }).catch(e => e);
  const writer = await readPidFile(join(dir, "tool.pid"));
  try {
    const leader = await readPidFile(join(dir, "leader.pid"));
    expect(await waitUntil(() => !isAlive(leader), 2_000)).toBe(true);
    expect(isAlive(writer)).toBe(true);
    const reason = new Error("lost project lock");
    const start = Date.now();
    controller.abort(reason);
    expect(await pending).toBe(reason);
    expect(Date.now() - start).toBeGreaterThanOrEqual(CLI_KILL_GRACE_MS - 10);
    expect(isAlive(writer)).toBe(false);
    const log = await readFile(join(dir, "log"), "utf8");
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(await readFile(join(dir, "log"), "utf8")).toBe(log);
  } finally {
    killIfAlive(writer);
  }
}, 15_000);

async function fakeGit(body: string) {
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "git"), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  vi.stubEnv("PATH", bin + ":" + process.env.PATH);
}

it("does not start a command after cancellation", async () => {
  await fakeGit("touch started");
  const reason = new Error("already canceled");
  await expect(runGitInGroup(["fetch"], { cwd: dir, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  expect(existsSync(join(dir, "started"))).toBe(false);
});

it("does not expose a Basic header or arbitrary stderr on failure", async () => {
  await fakeGit('echo "$GIT_CONFIG_VALUE_0" >&2; echo "private diagnostic" >&2; exit 1');
  await expect(runGitInGroup(["fetch"], {
    cwd: dir, token: "ghp_test", signal: new AbortController().signal,
  })).rejects.toThrow(/^Git command failed \(1\)$/);
});

it("aborts a running fetch and never starts checkout", async () => {
  const target = join(dir, "project");
  await mkdir(target);
  await fakeGit([
    'case "$1" in',
    '  config) echo false ;;',
    '  remote) exit 0 ;;',
    '  fetch) echo $$ > fetch.pid; exec sleep 30 ;;',
    '  *) touch checked-out ;;',
    "esac",
  ].join("\n"));
  const controller = new AbortController();
  const pending = fetchLatest({
    projectId: "project", url: "https://github.com/acme/app", pat: "ghp_test", branch: "main",
    signal: controller.signal,
  }).catch((error: unknown) => error);
  const pid = await readPidFile(join(target, "fetch.pid"));
  try {
    const reason = new Error("audit canceled");
    controller.abort(reason);
    expect(await pending).toBe(reason);
    expect(isAlive(pid)).toBe(false);
    expect(existsSync(join(target, "checked-out"))).toBe(false);
  } finally {
    killIfAlive(pid);
  }
}, 10_000);

it("isolates worker secrets and only adds the credential on the authenticated command", async () => {
  await fakeGit([
    'test -z "$DATABASE_URL$AUTH_SECRET$GIT_EDITOR$PAGER" || exit 1',
    'if [ "$1" = fetch ]; then',
    '  test -n "$GIT_CONFIG_VALUE_0" && test "$GIT_TERMINAL_PROMPT" = 0 || exit 2',
    'else',
    '  test -z "$GIT_CONFIG_VALUE_0" || exit 3',
    'fi',
  ].join("\n"));
  vi.stubEnv("GIT_EDITOR", "private-program");
  vi.stubEnv("PAGER", "private-program");
  vi.stubEnv("GIT_CONFIG_VALUE_0", "private-header");
  const opts = { cwd: dir, signal: new AbortController().signal };
  await runGitInGroup(["fetch"], { ...opts, token: "ghp_test" });
  await runGitInGroup(["checkout"], opts);
});
