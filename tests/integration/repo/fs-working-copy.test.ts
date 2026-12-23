// @vitest-environment node
/**
 * The working copy of a filesystem project, against real git
 * and real directories. The source must never change: no checkout, no
 * `.audit-graph/`, no writes (it may be a read-only mount). Every consumer
 * reads `<CLONE_BASE_DIR>/fs/<projectId>` instead.
 */
import { execFileSync } from "node:child_process";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
  readFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { AuditDomain } from "@/generated/prisma";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { log } from "@/lib/logger";
import {
  ensureFsWorkingCopy,
  FsWorkingCopyError,
  getFsWorkingCopyPath,
  materializeFsWorkingCopy,
} from "@/lib/repo/fs-working-copy";
import { buildContext } from "@/lib/audit/context-builder";
import { resolveLocalPath } from "@/lib/github/repo-manager";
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

let root: string;
let restoreEnv: () => Promise<void>;
let projectSeq = 0;
const readOnlyDirs: string[] = [];

beforeAll(async () => {
  // Git runs as a child process here (the test's own commands and simple-git in
  // the copy code): it gets no host credential, no host git config or hook, and
  // no GIT_DIR from a hook. The restore puts back every variable the test set.
  restoreEnv = await scrubProcessEnv();
  root = await mkdtemp(join(tmpdir(), "vibeaudit-fs-copy-"));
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
  // Restore write permission so the temp tree can be removed.
  while (readOnlyDirs.length > 0) {
    execFileSync("chmod", ["-R", "u+w", readOnlyDirs.pop()!]);
  }
});

afterAll(async () => {
  await restoreEnv();
  await rm(root, { recursive: true, force: true });
});

function nextProjectId(): string {
  projectSeq += 1;
  return `proj${projectSeq}`;
}

/** A git source with `main` checked out and a `feature` branch carrying its own file. */
async function makeGitSource(): Promise<string> {
  const src = await mkdtemp(join(root, "src-git-"));
  git(src, "init", "-q", "-b", "main");
  await writeFile(join(src, "README.md"), "main readme\n");
  git(src, "add", "README.md");
  git(src, "commit", "-q", "-m", "main: initial");
  git(src, "checkout", "-q", "-b", "feature");
  await mkdir(join(src, "src"), { recursive: true });
  await writeFile(join(src, "src", "feature.ts"), "export const feature = true;\n");
  git(src, "add", "src/feature.ts");
  git(src, "commit", "-q", "-m", "feature: add feature.ts");
  git(src, "checkout", "-q", "main");
  return src;
}

async function makePlainSource(): Promise<string> {
  const src = await mkdtemp(join(root, "src-plain-"));
  await mkdir(join(src, "src", "lib"), { recursive: true });
  await mkdir(join(src, "node_modules", "left-pad"), { recursive: true });
  await mkdir(join(src, "packages", "web", "node_modules", "dep"), { recursive: true });
  await writeFile(join(src, "package.json"), '{"name":"plain"}\n');
  await writeFile(join(src, "src", "lib", "util.ts"), "export const util = 1;\n");
  await writeFile(join(src, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
  await writeFile(join(src, "packages", "web", "index.ts"), "export {};\n");
  await writeFile(join(src, "packages", "web", "node_modules", "dep", "index.js"), "1;\n");
  return src;
}

/** Every path under `dir` with its size and mtime: a fingerprint of "unchanged". */
async function snapshot(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      const info = await stat(full);
      out.push(`${relative(dir, full)}|${info.size}|${info.mtimeMs}`);
      if (entry.isDirectory()) await walk(full);
    }
  }
  await walk(dir);
  return out.sort();
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** True when the copy fell back to a re-clone because the in-place refresh threw. */
function refreshFellBack(): boolean {
  return vi
    .mocked(log.warn)
    .mock.calls.some(([message]) => String(message).includes("Refresh failed"));
}

const HOST_FILE = "/etc/hosts";
const HOST_LINK = "hosts-link";
const FOLDER_LINK = "folder-link";

/** A link to a host file and a link to a folder of the source. */
async function addLinks(src: string): Promise<void> {
  await symlink(HOST_FILE, join(src, HOST_LINK));
  await symlink("src", join(src, FOLDER_LINK));
}

/** Commits the links on `branch` of a git source that has `main` checked out. */
async function commitLinks(src: string, branch: string): Promise<void> {
  git(src, "checkout", "-q", branch);
  await addLinks(src);
  git(src, "add", HOST_LINK, FOLDER_LINK);
  git(src, "commit", "-q", "-m", "links");
  git(src, "checkout", "-q", "main");
}

/** Each link of the source is a plain file with the link's target, and the copy holds no symlink. */
async function expectLinksAsText(copy: string): Promise<void> {
  expect((await lstat(join(copy, HOST_LINK))).isSymbolicLink()).toBe(false);
  expect(await readFile(join(copy, HOST_LINK), "utf8")).toBe(HOST_FILE);
  expect(await readFile(join(copy, FOLDER_LINK), "utf8")).toBe("src");
  expect(execFileSync("find", [copy, "-type", "l"], { encoding: "utf8" })).toBe("");
}

/** The copy an older release made of a git source: its links are real symlinks. */
async function makeOldGitCopy(projectId: string, src: string, branch: string): Promise<string> {
  const copy = getFsWorkingCopyPath(projectId);
  await mkdir(dirname(copy), { recursive: true });
  git(root, "clone", "-q", "--no-hardlinks", "--single-branch", "--branch", branch, src, copy);
  expect((await lstat(join(copy, HOST_LINK))).isSymbolicLink()).toBe(true);
  expect(symlinksSetting(copy)).toBe("unset");
  return copy;
}

function symlinksSetting(copy: string): string {
  return git(copy, "config", "--local", "--default", "unset", "--get", "core.symlinks");
}

function makeReadOnly(dir: string): void {
  execFileSync("chmod", ["-R", "a-w", dir]);
  readOnlyDirs.push(dir);
}

describe("getFsWorkingCopyPath", () => {
  it("is <CLONE_BASE_DIR>/fs/<projectId>, and resolveLocalPath returns it for filesystem projects", () => {
    expect(getFsWorkingCopyPath("abc")).toBe(join(root, "clones", "fs", "abc"));
    expect(
      resolveLocalPath({ id: "abc", repoType: "filesystem", repoPath: "/somewhere/else" })
    ).toBe(join(root, "clones", "fs", "abc"));
  });

  it("refuses an id that is not a single path segment", () => {
    expect(() => getFsWorkingCopyPath("../escape")).toThrow(/invalid projectId/);
    expect(() => getFsWorkingCopyPath("a/b")).toThrow(/invalid projectId/);
    expect(() => getFsWorkingCopyPath("")).toThrow(/invalid projectId/);
  });
});

describe("materializeFsWorkingCopy — git source", () => {
  let src: string;
  let projectId: string;

  beforeEach(async () => {
    src = await makeGitSource();
    projectId = nextProjectId();
  });

  it("rebuilds a link-free checkout whose worktree config overrides core.symlinks", async () => {
    const input = { projectId, sourcePath: src, branch: "main" };
    const copy = await materializeFsWorkingCopy(input);
    const before = await stat(join(copy, ".git"));
    git(copy, "config", "extensions.worktreeConfig", "true");
    git(copy, "config", "--worktree", "core.symlinks", "true");
    expect(symlinksSetting(copy)).toBe("false");
    expect(git(copy, "config", "--get", "core.symlinks")).toBe("true");
    await commitLinks(src, "main");

    await materializeFsWorkingCopy(input);

    await expectLinksAsText(copy);
    expect((await stat(join(copy, ".git"))).ino).not.toBe(before.ino);
    expect(git(copy, "config", "--get", "core.symlinks")).toBe("false");
  });

  it("copies the project's branch while the source stays on main and untouched", async () => {
    const before = await snapshot(src);

    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });
    // Snapshot before the assertions below run git in the source themselves
    // (`git status` refreshes the source's index stat cache).
    const after = await snapshot(src);

    expect(after).toEqual(before);
    expect(copy).toBe(getFsWorkingCopyPath(projectId));
    expect(await readFile(join(copy, "src", "feature.ts"), "utf8")).toContain("feature = true");
    expect(git(copy, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
    expect(git(src, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(src, "status", "--porcelain")).toBe("");
    expect(await exists(join(src, ".audit-graph"))).toBe(false);
  });

  it("works on a read-only source (chmod -R a-w) and leaves it unchanged", async () => {
    makeReadOnly(src);
    const before = await snapshot(src);

    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });

    expect(await exists(join(copy, "src", "feature.ts"))).toBe(true);
    expect(await snapshot(src)).toEqual(before);
    expect(git(src, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    // The copy itself stays writable: the CLIs write there.
    await mkdir(join(copy, ".audit-graph"));
    await writeFile(join(copy, ".audit-graph", "marker"), "x");
  });

  it("refreshes to a new commit on the branch and drops every untracked file, .audit-graph/ included", async () => {
    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });
    await mkdir(join(copy, ".audit-graph"));
    await writeFile(join(copy, ".audit-graph", "marker"), "graph");
    await writeFile(join(copy, "stray.txt"), "left by a CLI\n");
    await writeFile(join(copy, "README.md"), "edited in the copy\n");

    git(src, "checkout", "-q", "feature");
    await writeFile(join(src, "src", "second.ts"), "export const second = 2;\n");
    git(src, "add", "src/second.ts");
    git(src, "commit", "-q", "-m", "feature: second commit");
    const newHead = git(src, "rev-parse", "HEAD");
    git(src, "checkout", "-q", "main");

    const refreshed = await materializeFsWorkingCopy({
      projectId,
      sourcePath: src,
      branch: "feature",
    });

    expect(refreshed).toBe(copy);
    // The in-place refresh did the work, not the re-clone fallback.
    expect(refreshFellBack()).toBe(false);
    expect(git(copy, "rev-parse", "HEAD")).toBe(newHead);
    expect(await exists(join(copy, "src", "second.ts"))).toBe(true);
    // The graph store is outside the copy, so `git clean` spares nothing.
    expect(await exists(join(copy, ".audit-graph"))).toBe(false);
    expect(await exists(join(copy, "stray.txt"))).toBe(false);
    expect(await readFile(join(copy, "README.md"), "utf8")).toBe("main readme\n");
    expect(git(copy, "status", "--porcelain")).toBe("");
  });

  it("follows a branch change on refresh", async () => {
    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });
    expect(await exists(join(copy, "src", "feature.ts"))).toBe(true);

    await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });

    expect(refreshFellBack()).toBe(false);
    expect(git(copy, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(await exists(join(copy, "src", "feature.ts"))).toBe(false);
    expect(git(copy, "rev-parse", "HEAD")).toBe(git(src, "rev-parse", "main"));
  });

  it("re-clones a broken copy instead of failing, and keeps nothing of the old copy", async () => {
    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });
    await mkdir(join(copy, ".audit-graph"));
    await writeFile(join(copy, ".audit-graph", "marker"), "graph");
    // A leftover lock from a killed git process blocks `reset --hard`.
    await writeFile(join(copy, ".git", "index.lock"), "");

    await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });

    expect(await exists(join(copy, ".git", "index.lock"))).toBe(false);
    expect(await exists(join(copy, "src", "feature.ts"))).toBe(true);
    expect(await exists(join(copy, ".audit-graph"))).toBe(false);
    // The swap leaves no temp or `.old` dirs next to the copies.
    const leftovers = (await readdir(join(root, "clones", "fs"))).filter((name) =>
      name.includes(".tmp-")
    );
    expect(leftovers).toEqual([]);
  });

  it("fails with branch_not_found for a branch the source does not have", async () => {
    const error = await materializeFsWorkingCopy({
      projectId,
      sourcePath: src,
      branch: "does-not-exist",
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FsWorkingCopyError);
    expect((error as FsWorkingCopyError).code).toBe("branch_not_found");
    expect(await exists(getFsWorkingCopyPath(projectId))).toBe(false);
  });

  it("copies from the realpath of a source reached through a link, on the clone and on a refresh", async () => {
    const alias = join(root, `alias-${projectId}`);
    await symlink(src, alias);
    const real = await realpath(src);

    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: alias, branch: "feature" });

    // The copy reads the folder the root check approved, not the link: a link
    // retargeted after the check does not change what is copied.
    expect(git(copy, "remote", "get-url", "origin")).toBe(real);
    expect(await readFile(join(copy, "src", "feature.ts"), "utf8")).toContain("feature = true");

    await materializeFsWorkingCopy({ projectId, sourcePath: alias, branch: "feature" });

    expect(refreshFellBack()).toBe(false);
    expect(git(copy, "remote", "get-url", "origin")).toBe(real);
  });

  it("does not take a ref namespace for the branch (release/v1 is not release)", async () => {
    git(src, "branch", "release/v1");

    const error = await materializeFsWorkingCopy({
      projectId,
      sourcePath: src,
      branch: "release",
    }).catch((e: unknown) => e);

    expect((error as FsWorkingCopyError).code).toBe("branch_not_found");
  });
});

describe("materializeFsWorkingCopy — non-git source", () => {
  it("copies the tree without node_modules/ at any depth", async () => {
    const src = await makePlainSource();
    const projectId = nextProjectId();

    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });

    expect(await exists(join(copy, "package.json"))).toBe(true);
    expect(await exists(join(copy, "src", "lib", "util.ts"))).toBe(true);
    expect(await exists(join(copy, "packages", "web", "index.ts"))).toBe(true);
    expect(await exists(join(copy, "node_modules"))).toBe(false);
    expect(await exists(join(copy, "packages", "web", "node_modules"))).toBe(false);
    expect(await exists(join(src, "node_modules", "left-pad", "index.js"))).toBe(true);
  });

  it("copies a read-only tree into a writable copy, and a refresh keeps nothing of the old copy", async () => {
    const src = await makePlainSource();
    const projectId = nextProjectId();
    makeReadOnly(src);
    const before = await snapshot(src);

    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });
    await mkdir(join(copy, ".audit-graph"));
    await writeFile(join(copy, ".audit-graph", "marker"), "graph");
    await writeFile(join(copy, "src", "lib", "extra.ts"), "export {};\n");

    await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });

    // A refresh is a fresh copy: files that exist only in the copy are gone,
    // `.audit-graph/` included.
    expect(await exists(join(copy, ".audit-graph"))).toBe(false);
    expect(await exists(join(copy, "src", "lib", "extra.ts"))).toBe(false);
    expect(await exists(join(copy, "src", "lib", "util.ts"))).toBe(true);
    expect(await snapshot(src)).toEqual(before);
  });
});

describe("materializeFsWorkingCopy — symlinks in the source", () => {
  it("writes the committed links of a git source as text files", async () => {
    const src = await makeGitSource();
    await commitLinks(src, "feature");

    const copy = await materializeFsWorkingCopy({
      projectId: nextProjectId(),
      sourcePath: src,
      branch: "feature",
    });

    await expectLinksAsText(copy);
    expect(git(copy, "status", "--porcelain")).toBe("");
  });

  it("writes the links of a non-git source as text files", async () => {
    const src = await makePlainSource();
    await addLinks(src);

    const copy = await materializeFsWorkingCopy({
      projectId: nextProjectId(),
      sourcePath: src,
      branch: "main",
    });

    await expectLinksAsText(copy);
    expect((await lstat(join(src, HOST_LINK))).isSymbolicLink()).toBe(true);
  });

  it("clones an old git copy without core.symlinks=false again, instead of refreshing it", async () => {
    const src = await makeGitSource();
    await commitLinks(src, "feature");
    const projectId = nextProjectId();
    const copy = await makeOldGitCopy(projectId, src, "feature");
    // A refresh keeps the `.git` folder of the copy, a new clone does not.
    const marker = join(copy, ".git", "marker");
    await writeFile(marker, "x");

    await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });

    await expectLinksAsText(copy);
    expect(symlinksSetting(copy)).toBe("false");
    expect(await exists(marker)).toBe(false);
    expect(refreshFellBack()).toBe(false);
  });

  it("refreshes a copy with core.symlinks=false in place, and a new link arrives as text", async () => {
    const src = await makeGitSource();
    const projectId = nextProjectId();
    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });
    const marker = join(copy, ".git", "marker");
    await writeFile(marker, "x");
    await commitLinks(src, "feature");

    await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });

    await expectLinksAsText(copy);
    expect(await exists(marker)).toBe(true);
    expect(refreshFellBack()).toBe(false);
  });
});

describe("materializeFsWorkingCopy — non-git source with unreadable entries", () => {
  it("skips an unreadable file and an unreadable directory, copies the rest and warns once", async () => {
    const src = await makePlainSource();
    const projectId = nextProjectId();
    const lockedFile = join(src, "locked.txt");
    const lockedDir = join(src, "private");
    await writeFile(lockedFile, "x\n");
    await mkdir(lockedDir);
    await writeFile(join(lockedDir, "notes.txt"), "x\n");
    execFileSync("chmod", ["000", lockedFile, lockedDir]);
    try {
      const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });

      expect(await readFile(join(copy, "src", "lib", "util.ts"), "utf8")).toContain("util = 1");
      expect(await exists(join(copy, "locked.txt"))).toBe(false);
      expect(await exists(join(copy, "private", "notes.txt"))).toBe(false);
      const skippedWarnings = vi
        .mocked(log.warn)
        .mock.calls.filter(([message]) => String(message).includes("Skipped unreadable"));
      expect(skippedWarnings).toHaveLength(1);
      expect(skippedWarnings[0][1]).toMatchObject({ projectId, skipped: 2 });
    } finally {
      execFileSync("chmod", ["700", lockedDir]);
      execFileSync("chmod", ["600", lockedFile]);
    }
  });
});

describe("materializeFsWorkingCopy — source that contains the clone base dir", () => {
  it("does not copy the clone base dir into itself", async () => {
    const src = await makePlainSource();
    const projectId = nextProjectId();
    const savedBase = process.env.CLONE_BASE_DIR;
    process.env.CLONE_BASE_DIR = join(src, "clones");
    try {
      const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });

      expect(copy).toBe(join(src, "clones", "fs", projectId));
      expect(await readFile(join(copy, "src", "lib", "util.ts"), "utf8")).toContain("util = 1");
      expect(await exists(join(copy, "clones"))).toBe(false);
    } finally {
      process.env.CLONE_BASE_DIR = savedBase;
    }
  });

  // The same directory spelled two ways: through a symlinked ancestor and
  // through its real path. Only canonical paths show they are one directory.
  it.each([
    { label: "the clone base dir", base: "alias", source: "real" },
    { label: "the source", base: "real", source: "alias" },
  ] as const)(
    "does not copy the clone base dir into itself when $label goes through a symlink",
    async ({ base, source }) => {
      const src = await makePlainSource();
      const alias = join(root, `alias-${nextProjectId()}`);
      await symlink(src, alias);
      const spelled = { real: src, alias };
      const projectId = nextProjectId();
      const savedBase = process.env.CLONE_BASE_DIR;
      process.env.CLONE_BASE_DIR = join(spelled[base], "clones");
      try {
        const copy = await materializeFsWorkingCopy({
          projectId,
          sourcePath: spelled[source],
          branch: "main",
        });

        expect(await readFile(join(copy, "src", "lib", "util.ts"), "utf8")).toContain("util = 1");
        expect(await exists(join(copy, "clones"))).toBe(false);
      } finally {
        process.env.CLONE_BASE_DIR = savedBase;
      }
    }
  );
});

describe("materializeFsWorkingCopy — unreadable source", () => {
  it("fails with source_unreadable when the source does not exist", async () => {
    const error = await materializeFsWorkingCopy({
      projectId: nextProjectId(),
      sourcePath: join(root, "missing-source"),
      branch: "main",
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FsWorkingCopyError);
    expect((error as FsWorkingCopyError).code).toBe("source_unreadable");
  });

  it("fails with source_unreadable when the source is a file", async () => {
    const file = join(root, "not-a-dir.txt");
    await writeFile(file, "x");

    const error = await materializeFsWorkingCopy({
      projectId: nextProjectId(),
      sourcePath: file,
      branch: "main",
    }).catch((e: unknown) => e);

    expect((error as FsWorkingCopyError).code).toBe("source_unreadable");
  });
});

describe("ensureFsWorkingCopy", () => {
  it("creates a missing copy, then returns the existing one without refreshing it", async () => {
    const src = await makeGitSource();
    const projectId = nextProjectId();

    const copy = await ensureFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });
    const firstHead = git(copy, "rev-parse", "HEAD");

    git(src, "checkout", "-q", "feature");
    await writeFile(join(src, "later.ts"), "export {};\n");
    git(src, "add", "later.ts");
    git(src, "commit", "-q", "-m", "later");
    git(src, "checkout", "-q", "main");

    expect(await ensureFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" })).toBe(copy);
    expect(git(copy, "rev-parse", "HEAD")).toBe(firstHead);
    expect(await exists(join(copy, "later.ts"))).toBe(false);
  });

  it("keeps an existing copy on the project's branch when a tag has the branch's name", async () => {
    const src = await makeGitSource();
    git(src, "tag", "feature", "feature");
    const projectId = nextProjectId();
    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });
    expect(git(copy, "tag", "--list", "feature")).toBe("feature");
    const firstHead = git(copy, "rev-parse", "HEAD");

    git(src, "checkout", "-q", "feature");
    await writeFile(join(src, "later.ts"), "export {};\n");
    git(src, "add", "later.ts");
    git(src, "commit", "-q", "-m", "later");
    git(src, "checkout", "-q", "main");

    expect(await ensureFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" })).toBe(copy);
    expect(git(copy, "rev-parse", "HEAD")).toBe(firstHead);
    expect(await exists(join(copy, "later.ts"))).toBe(false);
  });
});

describe("ensureFsWorkingCopy — a copy from an older release", () => {
  it("clones a git copy without core.symlinks=false again before it returns it", async () => {
    const src = await makeGitSource();
    await commitLinks(src, "feature");
    const projectId = nextProjectId();
    const copy = await makeOldGitCopy(projectId, src, "feature");

    expect(await ensureFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" })).toBe(copy);

    await expectLinksAsText(copy);
    expect(symlinksSetting(copy)).toBe("false");
  });

  it("builds a non-git copy that holds a symlink again from its own files, and keeps a copy that holds none", async () => {
    const src = await makePlainSource();
    await addLinks(src);
    const projectId = nextProjectId();
    const copy = getFsWorkingCopyPath(projectId);
    await cp(src, copy, { recursive: true, verbatimSymlinks: true });
    expect((await lstat(join(copy, HOST_LINK))).isSymbolicLink()).toBe(true);
    // The source moves on: a copy that is not refreshed keeps its own files.
    await writeFile(join(src, "package.json"), '{"name":"changed"}\n');
    await writeFile(join(src, "later.ts"), "export {};\n");

    expect(await ensureFsWorkingCopy({ projectId, sourcePath: src, branch: "main" })).toBe(copy);

    await expectLinksAsText(copy);
    expect(await readFile(join(copy, "package.json"), "utf8")).toBe('{"name":"plain"}\n');
    expect(await exists(join(copy, "src", "lib", "util.ts"))).toBe(true);
    expect(await exists(join(copy, "later.ts"))).toBe(false);

    const rebuilt = (await stat(copy)).ino;
    await ensureFsWorkingCopy({ projectId, sourcePath: src, branch: "main" });
    expect((await stat(copy)).ino).toBe(rebuilt);
  });
});

describe("ensureFsWorkingCopy — branch change", () => {
  it("refreshes an existing copy that is on another branch than the project's", async () => {
    const src = await makeGitSource();
    const projectId = nextProjectId();
    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });

    expect(await ensureFsWorkingCopy({ projectId, sourcePath: src, branch: "main" })).toBe(copy);

    expect(git(copy, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(copy, "rev-parse", "HEAD")).toBe(git(src, "rev-parse", "main"));
    expect(await exists(join(copy, "src", "feature.ts"))).toBe(false);
  });
});

describe("buildContext on the working copy", () => {
  it("reads the project's branch and throws (no fallback) on a branch the copy does not have", async () => {
    const src = await makeGitSource();
    const projectId = nextProjectId();
    const copy = await materializeFsWorkingCopy({ projectId, sourcePath: src, branch: "feature" });

    const context = await buildContext(copy, AuditDomain.CODE_QUALITY, "feature");
    expect(context).toContain("--- src/feature.ts ---");

    const error = await buildContext(copy, AuditDomain.CODE_QUALITY, "missing-branch").catch(
      (caught: unknown) => caught
    );
    expect(String(error)).toMatch(/Failed to checkout branch "missing-branch"/);
    // The message reaches the user: it names no server path.
    expect(String(error)).not.toContain(copy);
    // The copy is still on the project's branch.
    expect(git(copy, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
  });

  it("skips the checkout on a non-git copy", async () => {
    const src = await makePlainSource();
    const copy = await materializeFsWorkingCopy({
      projectId: nextProjectId(),
      sourcePath: src,
      branch: "main",
    });

    const context = await buildContext(copy, AuditDomain.CODE_QUALITY, "main");

    expect(context).toContain("--- src/lib/util.ts ---");
  });
});
