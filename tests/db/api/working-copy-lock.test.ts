import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { acquireProjectLock } from "@/lib/queue/project-lock";
import { ensureFsWorkingCopy } from "@/lib/repo/fs-working-copy";

vi.mock("@/lib/logger", () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));

it("allows only one build of a project's git working copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "checkout-lock-"));
  try {
    const sourcePath = join(root, "source");
    const projectId = crypto.randomUUID();
    vi.stubEnv("CLONE_BASE_DIR", join(root, "clones"));
    vi.stubEnv("FS_PROJECT_ROOT", root);
    vi.stubEnv("AUTH_SECRET", "working-copy-test-only-dummy-secret");
    await mkdir(sourcePath);
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: sourcePath, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
    });
    git("init", "-q", "-b", "main");
    await writeFile(join(sourcePath, "example"), "committed content");
    git("add", "example");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "test");

    const lock = await acquireProjectLock(projectId);
    try {
      expect(lock.held).toBe(true);
      const [copy, second] = await Promise.all([
        ensureFsWorkingCopy({ projectId, sourcePath, branch: "main" }),
        acquireProjectLock(projectId).then(async (other) => {
          try {
            return other.held;
          } finally {
            await other.release();
          }
        }),
      ]);
      expect(second).toBe(false);
      expect(await readFile(join(copy, "example"), "utf8")).toBe("committed content");
    } finally {
      await lock.release();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
