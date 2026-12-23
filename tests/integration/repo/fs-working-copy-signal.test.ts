// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ensureFsWorkingCopy, materializeFsWorkingCopy } from "@/lib/repo/fs-working-copy";
import { isAlive, killIfAlive, readPidFile } from "../audit/fixtures/process-helpers";
import { scrubProcessEnv } from "../../scrubbed-env";

const afterCopy = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    copyFile: async (...args: Parameters<typeof fs.copyFile>) => {
      await fs.copyFile(...args);
      afterCopy();
    },
  };
});

let restore: () => Promise<void>;
let root: string;
let sourcePath: string;
const projectId = "fs-cancel";

beforeEach(async () => {
  restore = await scrubProcessEnv();
  root = await mkdtemp(join(tmpdir(), "fs-copy-abort-"));
  sourcePath = join(root, "source");
  await mkdir(sourcePath);
  vi.stubEnv("CLONE_BASE_DIR", join(root, "clones"));
  vi.stubEnv("FS_PROJECT_ROOT", root);
  vi.stubEnv("ALLOW_FILESYSTEM_PROJECTS", "true");
  await writeFile(join(sourcePath, "a.txt"), "original");
});

afterEach(async () => {
  afterCopy.mockReset();
  vi.unstubAllEnvs();
  await restore();
  await rm(root, { recursive: true, force: true });
});

async function assertUnchanged(target: string) {
  expect(await readFile(join(sourcePath, "a.txt"), "utf8")).toBe("new");
  expect(await readFile(join(target, "a.txt"), "utf8")).toBe("original");
  expect(await readdir(dirname(target))).toEqual([projectId]);
}

it("keeps the previous tree when the last plain file copy observes a cancel", async () => {
  const input = { projectId, sourcePath, branch: "main" };
  const target = await materializeFsWorkingCopy(input);
  await writeFile(join(sourcePath, "a.txt"), "new");
  const reason = new Error("audit stopped");
  const controller = new AbortController();
  afterCopy.mockImplementationOnce(() => controller.abort(reason));
  await expect(materializeFsWorkingCopy(input, { signal: controller.signal })).rejects.toBe(reason);
  await assertUnchanged(target);
});

it("does no work for an already canceled operation", async () => {
  const signal = AbortSignal.abort(new Error("stopped before copy"));
  for (const copy of [materializeFsWorkingCopy, ensureFsWorkingCopy]) {
    await expect(copy({ projectId, sourcePath, branch: "main" }, { signal })).rejects.toBe(signal.reason);
  }
  expect(await readdir(root)).toEqual(["source"]);
});

it("rebuilds on a branch switch in a temporary clone and waits for git on abort", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: sourcePath });
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "fixture");
  };
  git("init", "-q", "-b", "main");
  commit();
  const input = { projectId, sourcePath, branch: "main" };
  const target = await materializeFsWorkingCopy(input);
  git("checkout", "-qb", "next");
  await writeFile(join(sourcePath, "a.txt"), "new");
  commit();
  const controller = new AbortController();
  const binary = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const pidFile = join(root, "clone.pid");
  await writeFile(join(root, "git"), [
    "#!/bin/sh",
    'for arg in "$@"; do',
    '  if [ "$arg" = clone ]; then',
    `    echo $$ > "${pidFile}"`,
    '    exec sleep 15',
    '  fi',
    'done',
    `exec "${binary}" "$@"`,
  ].join("\n"), { mode: 0o755 });
  vi.stubEnv("PATH", root + ":" + process.env.PATH);
  const pending = ensureFsWorkingCopy({ ...input, branch: "next" }, { signal: controller.signal })
    .catch((error: unknown) => error);
  const pid = await readPidFile(pidFile);
  try {
    const reason = new Error("project lock lost");
    controller.abort(reason);
    expect(await pending).toBe(reason);
    expect(isAlive(pid)).toBe(false);
    await assertUnchanged(target);
  } finally {
    killIfAlive(pid);
  }
}, 15_000);
