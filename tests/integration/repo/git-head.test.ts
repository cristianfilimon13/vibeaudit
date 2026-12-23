// @vitest-environment node
/**
 * A non-git working copy sits under `<CLONE_BASE_DIR>/fs/<id>`. With
 * the default `./repos`, that folder is inside the app's own git checkout, so a
 * plain `git rev-parse HEAD` there returns the app's HEAD. The graph freshness
 * check, the indexer and the runner must see "no HEAD" instead.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { log } from "@/lib/logger";
import { readRepoRootHeadSha } from "@/lib/repo/git-head";
import { isOnOtherBranch } from "@/lib/repo/fs-working-copy";
import { isAlive, killIfAlive, readPidFile } from "../audit/fixtures/process-helpers";
import { scrubProcessEnv } from "../../scrubbed-env";

let restoreEnv: () => Promise<void>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

let root: string;
let appCheckout: string;
let appHead: string;

beforeAll(async () => {
  restoreEnv = await scrubProcessEnv();
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
  root = await mkdtemp(join(tmpdir(), "vibeaudit-git-head-"));
  appCheckout = join(root, "app");
  await mkdir(appCheckout);
  git(appCheckout, "init", "-q", "-b", "main");
  await writeFile(join(appCheckout, "README.md"), "app\n");
  git(appCheckout, "add", "README.md");
  git(appCheckout, "commit", "-q", "-m", "app: initial");
  appHead = git(appCheckout, "rev-parse", "HEAD");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await restoreEnv();
});

describe("readRepoRootHeadSha", () => {
  beforeEach(() => {
    vi.mocked(log.warn).mockClear();
  });

  it("returns the HEAD of a repo root", async () => {
    expect(await readRepoRootHeadSha(appCheckout)).toBe(appHead);
  });

  it("propagates cancellation of a HEAD probe without logging a git failure", async () => {
    const reason = new Error("run canceled");
    const controller = new AbortController();
    const probe = readRepoRootHeadSha(appCheckout, controller.signal);
    controller.abort(reason);
    await expect(probe).rejects.toBe(reason);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each(["rev-parse", "symbolic-ref"])("stops a %s probe that ignores SIGINT", async (command) => {
    const bin = join(root, command);
    await mkdir(bin);
    const pidFile = join(bin, "git.pid");
    await writeFile(join(bin, "git"),
      `#!/bin/sh\n[ "$1" = ${command} ] || exit 1\ntrap '' INT\necho $$ > "${pidFile}"\nexec sleep 20\n`,
      { mode: 0o755 }
    );
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const controller = new AbortController();
    const reason = new Error("lost the project lock");
    const probe = command === "rev-parse"
      ? readRepoRootHeadSha(appCheckout, controller.signal)
      : isOnOtherBranch(appCheckout, "main", controller.signal);
    let pid: number | undefined;
    try {
      pid = await readPidFile(pidFile);
      controller.abort(reason);
      await expect(probe).rejects.toBe(reason);
      expect(isAlive(pid)).toBe(false);
      expect(log.warn).not.toHaveBeenCalled();
    } finally {
      if (pid && isAlive(pid)) killIfAlive(pid);
      vi.unstubAllEnvs();
    }
  });

  it("returns null for a plain folder inside another checkout, not that checkout's HEAD", async () => {
    const copy = join(appCheckout, "repos", "fs", "p1");
    await mkdir(copy, { recursive: true });
    await writeFile(join(copy, "index.ts"), "export {};\n");

    expect(await readRepoRootHeadSha(copy)).toBeNull();
  });

  it("returns the nested repo's own HEAD for a git copy inside another checkout", async () => {
    const copy = join(appCheckout, "repos", "fs", "p2");
    await mkdir(copy, { recursive: true });
    git(copy, "init", "-q", "-b", "main");
    await writeFile(join(copy, "a.ts"), "export {};\n");
    git(copy, "add", "a.ts");
    git(copy, "commit", "-q", "-m", "copy: initial");

    const head = await readRepoRootHeadSha(copy);
    expect(head).toBe(git(copy, "rev-parse", "HEAD"));
    expect(head).not.toBe(appHead);
  });

  it("returns null for a repo without a commit and for a missing folder", async () => {
    const empty = join(root, "empty-repo");
    await mkdir(empty);
    git(empty, "init", "-q");

    expect(await readRepoRootHeadSha(empty)).toBeNull();
    expect(await readRepoRootHeadSha(join(root, "missing"))).toBeNull();
  });

  it("logs git's own error when it returns null after a git failure", async () => {
    const empty = join(root, "empty-repo-logged");
    await mkdir(empty);
    git(empty, "init", "-q");

    expect(await readRepoRootHeadSha(empty)).toBeNull();

    expect(log.warn).toHaveBeenCalledWith(
      "[GitHead] Cannot read HEAD",
      expect.objectContaining({ dir: empty, error: expect.stringMatching(/HEAD/) })
    );
  });

  it("logs nothing for a plain folder, which is not a git failure", async () => {
    const plain = join(root, "plain-folder");
    await mkdir(plain);

    expect(await readRepoRootHeadSha(plain)).toBeNull();
    expect(log.warn).not.toHaveBeenCalled();
  });
});
