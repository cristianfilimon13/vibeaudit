/**
 * How the filesystem working copy fails, on a real filesystem.
 * `node:fs/promises` passes through to the real module; a test plants a hook
 * to delete an entry mid-walk, fill the disk or slow a copy down.
 */
import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fsHooks = vi.hoisted(() => ({
  beforeCopyFile: null as null | ((from: string) => Promise<void>),
  beforeAccess: null as null | ((path: string) => Promise<void>),
  beforeReadlink: null as null | ((path: string) => Promise<void>),
  statfs: null as null | ((path: string) => Promise<unknown>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  const hooked = {
    ...original,
    copyFile: async (...args: Parameters<typeof original.copyFile>) => {
      await fsHooks.beforeCopyFile?.(String(args[0]));
      return original.copyFile(...args);
    },
    access: async (...args: Parameters<typeof original.access>) => {
      await fsHooks.beforeAccess?.(String(args[0]));
      return original.access(...args);
    },
    readlink: async (...args: Parameters<typeof original.readlink>) => {
      await fsHooks.beforeReadlink?.(String(args[0]));
      return original.readlink(...args);
    },
    statfs: async (...args: Parameters<typeof original.statfs>) =>
      fsHooks.statfs ? fsHooks.statfs(String(args[0])) : original.statfs(...args),
  };
  return { ...hooked, default: hooked };
});
// `repo-manager` (the free-space check) imports the bare specifier.
vi.mock("fs/promises", async () => import("node:fs/promises"));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { FilesystemDisabledError, FilesystemRootError } from "@/lib/audit/tools/path-guard";
import { log } from "@/lib/logger";
import {
  ensureFsWorkingCopy,
  FsWorkingCopyError,
  getFsWorkingCopyPath,
  materializeFsWorkingCopy,
} from "@/lib/repo/fs-working-copy";
import { FS_WORKING_COPY_DEADLINE_MS } from "@/lib/watchdog-constants";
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

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" });
}

let root: string;
let restoreEnv: () => Promise<void>;
let projectSeq = 0;

beforeAll(async () => {
  // Git runs as a child process here (the test's own commands and Git in
  // the copy code): it gets no host credential, no host git config or hook, and
  // no GIT_DIR from a hook. The restore puts back every variable the test set.
  restoreEnv = await scrubProcessEnv();
  root = await mkdtemp(join(tmpdir(), "vibeaudit-fs-copy-fail-"));
  process.env.CLONE_BASE_DIR = join(root, "clones");
});

beforeEach(() => {
  vi.mocked(log.warn).mockClear();
  // Every copy checks the allowed filesystem root again: the sources live under `root`.
  vi.stubEnv("FS_PROJECT_ROOT", root);
  vi.stubEnv("ALLOW_FILESYSTEM_PROJECTS", "true");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fsHooks.beforeCopyFile = null;
  fsHooks.beforeAccess = null;
  fsHooks.beforeReadlink = null;
  fsHooks.statfs = null;
});

afterAll(async () => {
  await restoreEnv();
  await rm(root, { recursive: true, force: true });
});

function nextProjectId(): string {
  projectSeq += 1;
  return `fail${projectSeq}`;
}

async function makePlainSource(parent = root): Promise<string> {
  const src = await mkdtemp(join(parent, "src-plain-"));
  await mkdir(join(src, "src"), { recursive: true });
  await writeFile(join(src, "src", "keep.ts"), "export const keep = 1;\n");
  return src;
}

async function makeGitSource(): Promise<string> {
  const src = await mkdtemp(join(root, "src-git-"));
  git(src, "init", "-q", "-b", "main");
  await writeFile(join(src, "README.md"), "main readme\n");
  git(src, "add", "README.md");
  git(src, "commit", "-q", "-m", "main: initial");
  return src;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** The temp and `.old` dirs a copy of `projectId` leaves beside the working copy. */
async function tempSiblings(projectId: string): Promise<string[]> {
  const parent = join(getFsWorkingCopyPath(projectId), "..");
  return (await readdir(parent)).filter((name) => name.startsWith(`.${projectId}.tmp-`));
}


describe("materializeFsWorkingCopy — entries that vanish during the copy", () => {
  it("skips a file, a directory and a symlink deleted mid-walk, and copies the rest", async () => {
    const src = await makePlainSource();
    await writeFile(join(src, "gone.txt"), "x\n");
    await mkdir(join(src, "gone-dir"));
    await writeFile(join(src, "gone-dir", "inner.txt"), "x\n");
    await symlink("src/keep.ts", join(src, "gone-link"));
    fsHooks.beforeCopyFile = async (from) => {
      if (from.endsWith("/gone.txt")) await rm(from);
    };
    fsHooks.beforeAccess = async (path) => {
      if (path.endsWith("/gone-dir")) await rm(path, { recursive: true });
    };
    fsHooks.beforeReadlink = async (path) => {
      if (path.endsWith("/gone-link")) await rm(path);
    };
    const projectId = nextProjectId();

    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });

    expect(await readFile(join(copy, "src", "keep.ts"), "utf8")).toContain("keep = 1");
    expect(await exists(join(copy, "gone.txt"))).toBe(false);
    expect(await exists(join(copy, "gone-dir"))).toBe(false);
    expect(await exists(join(copy, "gone-link"))).toBe(false);
    // A vanished entry is not an unreadable one: nothing to warn about.
    expect(
      vi.mocked(log.warn).mock.calls.some(([message]) => String(message).includes("Skipped"))
    ).toBe(false);
  });
});

describe("materializeFsWorkingCopy — full disk", () => {
  it("fails with disk_full before copying when the clone base dir has no free space", async () => {
    const src = await makePlainSource();
    const projectId = nextProjectId();
    fsHooks.statfs = async () => ({ bavail: 1, bsize: 4096, blocks: 1, bfree: 1, files: 1, ffree: 1, type: 0 });
    let copied = 0;
    fsHooks.beforeCopyFile = async () => {
      copied += 1;
    };

    const result = materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });

    await expect(result).rejects.toBeInstanceOf(FsWorkingCopyError);
    await expect(result).rejects.toMatchObject({ code: "disk_full" });
    await expect(result).rejects.toThrow(/^disk_full: /);
    expect(copied).toBe(0);
    expect(await exists(getFsWorkingCopyPath(projectId))).toBe(false);
  });

  it.each([
    ["an ENOSPC errno", () => Object.assign(new Error("copyfile failed"), { code: "ENOSPC" })],
    ["git's message", () => new Error("fatal: write error: No space left on device")],
  ])("fails with disk_full on %s during the copy, and leaves no temp dir", async (_label, failure) => {
    const src = await makePlainSource();
    const projectId = nextProjectId();
    fsHooks.beforeCopyFile = async () => {
      throw failure();
    };

    const result = materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });

    await expect(result).rejects.toMatchObject({ code: "disk_full" });
    expect(await exists(getFsWorkingCopyPath(projectId))).toBe(false);
    expect(await tempSiblings(projectId)).toEqual([]);
  });
});

describe("materializeFsWorkingCopy — wall-clock deadline", () => {
  it("stops a directory copy past the deadline, keeps the previous copy and leaves no temp dir", async () => {
    const src = await makePlainSource();
    const projectId = nextProjectId();
    for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile(join(src, name), "x\n");
    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });
    await writeFile(join(src, "src", "keep.ts"), "export const keep = 2;\n");
    // Every file copy outlasts the deadline: the walk must stop at the next entry.
    fsHooks.beforeCopyFile = () => new Promise((resolve) => setTimeout(resolve, 50));

    const result = materializeFsWorkingCopy(
      { projectId, sourcePath: src, branch: "main" },
      { deadlineMs: 10 }
    );

    await expect(result).rejects.toMatchObject({ code: "copy_failed" });
    await expect(result).rejects.toThrow(/deadline/);
    expect(await readFile(join(copy, "src", "keep.ts"), "utf8")).toContain("keep = 1");
    expect(await tempSiblings(projectId)).toEqual([]);
  });

  it("fails when the last file copy outlasts the deadline, and keeps the previous copy", async () => {
    // One file in the source: no later entry runs the per-entry check, so only
    // a check after the walk stops the swap.
    const src = await makePlainSource();
    const projectId = nextProjectId();
    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });
    await writeFile(join(src, "src", "keep.ts"), "export const keep = 2;\n");
    fsHooks.beforeCopyFile = (from) =>
      from.endsWith("keep.ts")
        ? new Promise((resolve) => setTimeout(resolve, 400))
        : Promise.resolve();

    const result = materializeFsWorkingCopy(
      { projectId, sourcePath: src, branch: "main" },
      { deadlineMs: 200 }
    );

    await expect(result).rejects.toMatchObject({ code: "copy_failed" });
    await expect(result).rejects.toThrow(/deadline/);
    expect(await readFile(join(copy, "src", "keep.ts"), "utf8")).toContain("keep = 1");
    expect(await tempSiblings(projectId)).toEqual([]);
  });

  it("gives git the whole deadline: no probe timeout preempts it", async () => {
    const src = await makeGitSource();
    const projectId = nextProjectId();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });
      await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });
      expect(timeout).toHaveBeenCalled();
      for (const [limit] of timeout.mock.calls) {
        expect(limit).toBeGreaterThan(FS_WORKING_COPY_DEADLINE_MS);
      }
    } finally {
      timeout.mockRestore();
    }
  });

  it("stops a git clone past the deadline", async () => {
    const src = await makeGitSource();
    const projectId = nextProjectId();

    const result = materializeFsWorkingCopy(
      { projectId, sourcePath: src, branch: "main" },
      { deadlineMs: 1 }
    );

    await expect(result).rejects.toMatchObject({ code: "copy_failed" });
    await expect(result).rejects.toThrow(/deadline/);
    expect(await exists(getFsWorkingCopyPath(projectId))).toBe(false);
  });
});

describe("materializeFsWorkingCopy — temp dirs left by a crash", () => {
  it("removes the project's temp and .old dirs older than the deadline, and keeps fresh and foreign ones", async () => {
    const src = await makePlainSource();
    const projectId = nextProjectId();
    const otherId = nextProjectId();
    const parent = join(getFsWorkingCopyPath(projectId), "..");
    await mkdir(parent, { recursive: true });
    const stale = new Date(Date.now() - FS_WORKING_COPY_DEADLINE_MS - 5 * 60 * 1000);
    const staleTmp = join(parent, `.${projectId}.tmp-crash1`);
    const staleOld = join(parent, `.${projectId}.tmp-crash2.old`);
    const freshTmp = join(parent, `.${projectId}.tmp-live`);
    const foreignTmp = join(parent, `.${otherId}.tmp-crash`);
    for (const dir of [staleTmp, staleOld, freshTmp, foreignTmp]) {
      await mkdir(dir);
      await writeFile(join(dir, "partial.txt"), "x\n");
    }
    for (const dir of [staleTmp, staleOld, foreignTmp]) await utimes(dir, stale, stale);

    await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });

    expect(await tempSiblings(projectId)).toEqual([`.${projectId}.tmp-live`]);
    expect(await tempSiblings(otherId)).toEqual([`.${otherId}.tmp-crash`]);
  });

  it("removes them on a git refresh too, which builds no temp dir", async () => {
    const src = await makeGitSource();
    const projectId = nextProjectId();
    await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });
    const parent = join(getFsWorkingCopyPath(projectId), "..");
    const stale = new Date(Date.now() - FS_WORKING_COPY_DEADLINE_MS - 5 * 60 * 1000);
    const staleTmp = join(parent, `.${projectId}.tmp-crash1`);
    await mkdir(staleTmp);
    await writeFile(join(staleTmp, "partial.txt"), "x\n");
    await utimes(staleTmp, stale, stale);

    // The copy exists and is a git clone: this run refreshes it in place.
    await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });

    expect(await tempSiblings(projectId)).toEqual([]);
  });
});

describe("the allowed filesystem root, checked again on every copy", () => {
  // The allowed root of these cases is a folder inside `root`: a sibling folder
  // under `root` is outside it.
  let allowedRoot: string;

  beforeEach(async () => {
    allowedRoot = await mkdtemp(join(root, "allowed-"));
    vi.stubEnv("FS_PROJECT_ROOT", allowedRoot);
  });

  const BUILDERS = [
    ["materializeFsWorkingCopy", materializeFsWorkingCopy],
    ["ensureFsWorkingCopy", ensureFsWorkingCopy],
  ] as const;

  /** A source inside the allowed root, and the working copy built from it. */
  async function sourceWithCopy(): Promise<{ src: string; projectId: string; copy: string }> {
    const src = await makePlainSource(allowedRoot);
    const projectId = nextProjectId();
    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });
    return { src, projectId, copy };
  }

  async function failureOf(promise: Promise<string>): Promise<FsWorkingCopyError> {
    const error = await promise.then(
      (path) => new Error(`expected a refusal, got the copy ${path}`),
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(FsWorkingCopyError);
    return error as FsWorkingCopyError;
  }

  it("refuses to refresh the copy after the source moved out of FS_PROJECT_ROOT", async () => {
    const { src, projectId, copy } = await sourceWithCopy();
    // The folder moves out of the allowed root. Its old path becomes a link to
    // the new place, so the project's stored path still resolves.
    const moved = join(await mkdtemp(join(root, "outside-")), "moved");
    await rename(src, moved);
    await symlink(moved, src);
    await writeFile(join(moved, "src", "keep.ts"), "export const keep = 2;\n");

    const error = await failureOf(
      materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" })
    );

    expect(error.code).toBe("source_outside_root");
    expect(error.cause).toBeInstanceOf(FilesystemRootError);
    expect(error.publicMessage).toBe(
      "source_outside_root: the source folder is outside the allowed filesystem root"
    );
    // The copy is not refreshed from the folder outside the root.
    expect(await readFile(join(copy, "src", "keep.ts"), "utf8")).toContain("keep = 1");
  });

  it("ensureFsWorkingCopy refuses an existing copy once the source is outside FS_PROJECT_ROOT", async () => {
    const { src, projectId } = await sourceWithCopy();
    // The operator points the allowed root at another folder.
    vi.stubEnv("FS_PROJECT_ROOT", await mkdtemp(join(root, "allowed-")));

    const error = await failureOf(
      ensureFsWorkingCopy({ projectId, sourcePath: src, branch: "main" })
    );

    expect(error.code).toBe("source_outside_root");
    expect(error.cause).toBeInstanceOf(FilesystemRootError);
  });

  it.each(BUILDERS)(
    "%s fails with filesystem_disabled when filesystem projects are switched off",
    async (_name, build) => {
      const { src, projectId } = await sourceWithCopy();
      vi.stubEnv("ALLOW_FILESYSTEM_PROJECTS", "false");

      const error = await failureOf(build({ projectId, sourcePath: src, branch: "main" }));

      expect(error.code).toBe("filesystem_disabled");
      expect(error.cause).toBeInstanceOf(FilesystemDisabledError);
      expect(error.publicMessage).toBe(
        "filesystem_disabled: filesystem projects are turned off on this instance"
      );
    }
  );

  it.each(BUILDERS)(
    "%s fails with filesystem_disabled when FS_PROJECT_ROOT is blank",
    async (_name, build) => {
      const { src, projectId } = await sourceWithCopy();
      // A blank root refuses every path: it stops filesystem audits like the switch.
      vi.stubEnv("FS_PROJECT_ROOT", "");

      const error = await failureOf(build({ projectId, sourcePath: src, branch: "main" }));

      expect(error.code).toBe("filesystem_disabled");
      expect(error.cause).toBeInstanceOf(FilesystemRootError);
      expect(error.cause).toMatchObject({ code: "root_unset" });
    }
  );

  it.each(BUILDERS)(
    "%s fails with filesystem_disabled when FS_PROJECT_ROOT does not exist",
    async (_name, build) => {
      const { src, projectId } = await sourceWithCopy();
      // The operator points the root at a folder that is not there: the
      // instance setting is broken, not the project's source folder.
      const missingRoot = join(root, "no-such-root");
      vi.stubEnv("FS_PROJECT_ROOT", missingRoot);

      const error = await failureOf(build({ projectId, sourcePath: src, branch: "main" }));

      expect(error.code).toBe("filesystem_disabled");
      expect(error.cause).toBeInstanceOf(FilesystemRootError);
      expect(error.cause).toMatchObject({ code: "root_unresolved" });
      expect((error.cause as Error).message).toContain(`FS_PROJECT_ROOT '${missingRoot}'`);
    }
  );

  it.each(BUILDERS)(
    "%s fails with source_unreadable when the source folder is gone",
    async (_name, build) => {
      const { src, projectId } = await sourceWithCopy();
      await rm(src, { recursive: true, force: true });

      const error = await failureOf(build({ projectId, sourcePath: src, branch: "main" }));

      expect(error.code).toBe("source_unreadable");
      expect(error.cause).toMatchObject({ code: "ENOENT" });
    }
  );

  it("fails with source_outside_root on a link inside FS_PROJECT_ROOT to a folder outside it", async () => {
    const outside = await makePlainSource(await mkdtemp(join(root, "outside-")));
    const link = join(allowedRoot, "link-out");
    await symlink(outside, link);
    const projectId = nextProjectId();

    const error = await failureOf(
      materializeFsWorkingCopy({ projectId, sourcePath: link, branch: "main" })
    );

    expect(error.code).toBe("source_outside_root");
    expect(await exists(getFsWorkingCopyPath(projectId))).toBe(false);
  });

  it("fails with source_outside_root on a source inside the clone base dir", async () => {
    const cloneBaseDir = join(allowedRoot, "clones");
    await mkdir(cloneBaseDir);
    vi.stubEnv("CLONE_BASE_DIR", cloneBaseDir);
    const src = await makePlainSource(cloneBaseDir);
    const projectId = nextProjectId();

    const error = await failureOf(
      materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" })
    );

    expect(error.code).toBe("source_outside_root");
    expect(await exists(getFsWorkingCopyPath(projectId))).toBe(false);
  });
});
