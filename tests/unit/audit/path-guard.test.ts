import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("assertFilesystemRepoAllowed", () => {
  const originalEnv = process.env;
  const tempDirs: string[] = [];

  async function tempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    process.env = originalEnv;
    await Promise.all(
      tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
    );
  });

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
    process.env.AUTH_SECRET = "test-secret";
    delete process.env.ALLOW_FILESYSTEM_PROJECTS;
    delete process.env.FS_PROJECT_ROOT;
    delete process.env.CLONE_BASE_DIR;
  });

  it("rejects every filesystem path when the feature flag is off", async () => {
    const root = await tempDir("vibeaudit-fs-root-");
    const repo = join(root, "repo");
    await mkdir(repo);
    process.env.FS_PROJECT_ROOT = root;
    // The flag is on by default, so "off" is an explicit false.
    process.env.ALLOW_FILESYSTEM_PROJECTS = "false";

    const { FilesystemDisabledError, assertFilesystemRepoAllowed } = await import(
      "@/lib/audit/tools/path-guard"
    );

    await expect(assertFilesystemRepoAllowed(repo)).rejects.toBeInstanceOf(
      FilesystemDisabledError
    );
    await expect(assertFilesystemRepoAllowed(repo)).rejects.toThrow(
      "Filesystem projects are disabled"
    );
  });

  it("returns the realpath-resolved repo path when it is inside FS_PROJECT_ROOT", async () => {
    const root = await tempDir("vibeaudit-fs-root-");
    const repo = join(root, "repo");
    await mkdir(repo);
    process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
    process.env.FS_PROJECT_ROOT = root;

    const { assertFilesystemRepoAllowed } = await import(
      "@/lib/audit/tools/path-guard"
    );

    await expect(assertFilesystemRepoAllowed(repo)).resolves.toBe(
      await realpath(repo)
    );
  });

  it.each([
    ["unset", undefined],
    ["blank", "   "],
  ])("rejects filesystem projects with root_unset when FS_PROJECT_ROOT is %s", async (_label, value) => {
    const root = await tempDir("vibeaudit-fs-root-");
    const repo = join(root, "repo");
    await mkdir(repo);
    process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
    if (value !== undefined) process.env.FS_PROJECT_ROOT = value;

    const { FilesystemRootError, assertFilesystemRepoAllowed } = await import(
      "@/lib/audit/tools/path-guard"
    );

    const error = await assertFilesystemRepoAllowed(repo).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FilesystemRootError);
    expect(error).toMatchObject({
      name: "FilesystemRootError",
      code: "root_unset",
      message: "FS_PROJECT_ROOT must be configured when filesystem projects are enabled",
    });
  });

  it("rejects the root path itself", async () => {
    const root = await tempDir("vibeaudit-fs-root-");
    process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
    process.env.FS_PROJECT_ROOT = root;

    const { FilesystemRootError, assertFilesystemRepoAllowed } = await import(
      "@/lib/audit/tools/path-guard"
    );

    const error = await assertFilesystemRepoAllowed(root).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FilesystemRootError);
    expect(error).toMatchObject({
      name: "FilesystemRootError",
      code: "outside_root",
      message: `Path '${root}' resolves outside the filesystem project root`,
    });
  });

  it("rejects paths outside FS_PROJECT_ROOT", async () => {
    const root = await tempDir("vibeaudit-fs-root-");
    const outsideParent = await tempDir("vibeaudit-fs-outside-");
    const outsideRepo = join(outsideParent, "repo");
    await mkdir(outsideRepo);
    process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
    process.env.FS_PROJECT_ROOT = root;

    const { FilesystemRootError, assertFilesystemRepoAllowed } = await import(
      "@/lib/audit/tools/path-guard"
    );

    const error = await assertFilesystemRepoAllowed(outsideRepo).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FilesystemRootError);
    expect(error).toMatchObject({
      name: "FilesystemRootError",
      code: "outside_root",
      message: `Path '${outsideRepo}' resolves outside the filesystem project root`,
    });
  });

  it("rejects symlink escapes that resolve outside FS_PROJECT_ROOT", async () => {
    const root = await tempDir("vibeaudit-fs-root-");
    const outsideParent = await tempDir("vibeaudit-fs-outside-");
    const outsideRepo = join(outsideParent, "repo");
    const linkPath = join(root, "repo-link");
    await mkdir(outsideRepo);
    await symlink(outsideRepo, linkPath);
    process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
    process.env.FS_PROJECT_ROOT = root;

    const { FilesystemRootError, assertFilesystemRepoAllowed } = await import(
      "@/lib/audit/tools/path-guard"
    );

    const error = await assertFilesystemRepoAllowed(linkPath).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FilesystemRootError);
    expect(error).toMatchObject({
      name: "FilesystemRootError",
      code: "outside_root",
      message: `Path '${linkPath}' resolves outside the filesystem project root`,
    });
  });

  it("rejects paths inside CLONE_BASE_DIR", async () => {
    const root = await tempDir("vibeaudit-fs-root-");
    const cloneBaseDir = join(root, "clones");
    const repo = join(cloneBaseDir, "repo");
    await mkdir(cloneBaseDir);
    await mkdir(repo);
    process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
    process.env.FS_PROJECT_ROOT = root;
    process.env.CLONE_BASE_DIR = cloneBaseDir;

    const { FilesystemRootError, assertFilesystemRepoAllowed } = await import(
      "@/lib/audit/tools/path-guard"
    );

    // A source inside the clone base dir counts as outside the allowed root.
    const error = await assertFilesystemRepoAllowed(repo).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FilesystemRootError);
    expect(error).toMatchObject({
      name: "FilesystemRootError",
      code: "outside_root",
      message: "Filesystem projects cannot point inside the clone base directory",
    });
  });

  // Without CLONE_BASE_DIR the workers clone into ./repos. The link case shows
  // that the default goes through realpath() too.
  it.each([
    ["a folder", false, "repo"],
    ["a link to a folder", true, "repo"],
    ["a folder with a child named ..repo", false, "..repo"],
  ])(
    "rejects paths inside the default ./repos when CLONE_BASE_DIR is unset and ./repos is %s",
    async (_label, linked, child) => {
      const root = await tempDir("vibeaudit-fs-root-");
      const clones = join(root, linked ? "clones" : "repos");
      const repo = join(clones, child);
      await mkdir(repo, { recursive: true });
      if (linked) await symlink(clones, join(root, "repos"));
      process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
      process.env.FS_PROJECT_ROOT = root;

      const { FilesystemRootError, assertFilesystemRepoAllowed } = await import(
        "@/lib/audit/tools/path-guard"
      );

      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      try {
        const error = await assertFilesystemRepoAllowed(repo).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(FilesystemRootError);
        expect(error).toMatchObject({
          name: "FilesystemRootError",
          code: "outside_root",
          message: "Filesystem projects cannot point inside the clone base directory",
        });
      } finally {
        cwd.mockRestore();
      }
    }
  );

  it("lets the realpath error of a missing repo through, not a FilesystemRootError", async () => {
    const root = await tempDir("vibeaudit-fs-root-");
    process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
    process.env.FS_PROJECT_ROOT = root;

    const { FilesystemRootError, assertFilesystemRepoAllowed } = await import(
      "@/lib/audit/tools/path-guard"
    );

    const error = await assertFilesystemRepoAllowed(join(root, "missing")).catch(
      (e: unknown) => e
    );
    expect(error).toMatchObject({ code: "ENOENT" });
    expect(error).not.toBeInstanceOf(FilesystemRootError);
  });

  it("throws root_unresolved, naming the setting, when FS_PROJECT_ROOT does not exist", async () => {
    const root = await tempDir("vibeaudit-fs-root-");
    const missingRoot = join(root, "missing-root");
    process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
    process.env.FS_PROJECT_ROOT = missingRoot;

    const { FilesystemRootError, assertFilesystemRepoAllowed } = await import(
      "@/lib/audit/tools/path-guard"
    );

    const error = await assertFilesystemRepoAllowed(join(root, "repo")).catch(
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(FilesystemRootError);
    expect(error).toMatchObject({ code: "root_unresolved" });
    expect((error as Error).message).toContain(`FS_PROJECT_ROOT '${missingRoot}'`);
    expect((error as Error).cause).toMatchObject({ code: "ENOENT" });
  });

  it("throws root_unresolved, naming the setting, when CLONE_BASE_DIR cannot be resolved", async () => {
    const root = await tempDir("vibeaudit-fs-root-");
    const repo = join(root, "repo");
    await mkdir(repo);
    await writeFile(join(root, "a-file"), "not a folder\n");
    const cloneBaseDir = join(root, "a-file", "clones");
    process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
    process.env.FS_PROJECT_ROOT = root;
    process.env.CLONE_BASE_DIR = cloneBaseDir;

    const { FilesystemRootError, assertFilesystemRepoAllowed } = await import(
      "@/lib/audit/tools/path-guard"
    );

    const error = await assertFilesystemRepoAllowed(repo).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FilesystemRootError);
    expect(error).toMatchObject({ code: "root_unresolved" });
    expect((error as Error).message).toContain(`CLONE_BASE_DIR '${cloneBaseDir}'`);
    expect((error as Error).cause).toMatchObject({ code: "ENOTDIR" });
  });

  it("allows valid filesystem repos when CLONE_BASE_DIR is configured but missing", async () => {
    const root = await tempDir("vibeaudit-fs-root-");
    const repo = join(root, "repo");
    await mkdir(repo);
    process.env.ALLOW_FILESYSTEM_PROJECTS = "true";
    process.env.FS_PROJECT_ROOT = root;
    process.env.CLONE_BASE_DIR = join(root, "clones");

    const { assertFilesystemRepoAllowed } = await import(
      "@/lib/audit/tools/path-guard"
    );

    await expect(assertFilesystemRepoAllowed(repo)).resolves.toBe(
      await realpath(repo)
    );
  });
});

describe("assertPathInRepo", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
    );
  });

  async function makeRepo() {
    const parent = await mkdtemp(join(tmpdir(), "vibeaudit-repo-guard-"));
    tempDirs.push(parent);
    const repo = join(parent, "repo");
    await mkdir(repo);
    await writeFile(join(repo, "file.ts"), "ok\n");
    await writeFile(join(parent, "secret.txt"), "nope\n");
    return { parent, repo };
  }

  it("returns the realpath of a path inside the repository", async () => {
    const { repo } = await makeRepo();
    const { assertPathInRepo } = await import("@/lib/audit/tools/path-guard");

    await expect(assertPathInRepo(repo, "file.ts")).resolves.toBe(
      await realpath(join(repo, "file.ts"))
    );
  });

  it("returns the realpath of a file under a folder whose name starts with '..'", async () => {
    const { repo } = await makeRepo();
    await mkdir(join(repo, "..config"));
    await writeFile(join(repo, "..config", "app.ts"), "ok\n");
    const { assertPathInRepo } = await import("@/lib/audit/tools/path-guard");

    await expect(assertPathInRepo(repo, "..config/app.ts")).resolves.toBe(
      await realpath(join(repo, "..config", "app.ts"))
    );
  });

  it("throws a RepoPathError with code unsupported_path for a backslash separator", async () => {
    const { repo } = await makeRepo();
    const { RepoPathError, assertPathInRepo } = await import(
      "@/lib/audit/tools/path-guard"
    );

    const error = await assertPathInRepo(repo, "..\\secret.txt").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RepoPathError);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: "RepoPathError",
      code: "unsupported_path",
      message: "Path '..\\secret.txt' uses unsupported separators",
    });
  });

  it("throws a RepoPathError with code missing for a path that does not exist", async () => {
    const { repo } = await makeRepo();
    const { RepoPathError, assertPathInRepo } = await import(
      "@/lib/audit/tools/path-guard"
    );

    const error = await assertPathInRepo(repo, "missing.ts").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RepoPathError);
    expect(error).toMatchObject({
      name: "RepoPathError",
      code: "missing",
      message: "Path 'missing.ts' does not exist",
    });
  });

  it("throws a RepoPathError with code outside_repo for parent traversal", async () => {
    const { repo } = await makeRepo();
    const { RepoPathError, assertPathInRepo } = await import(
      "@/lib/audit/tools/path-guard"
    );

    const error = await assertPathInRepo(repo, "../secret.txt").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RepoPathError);
    expect(error).toMatchObject({
      name: "RepoPathError",
      code: "outside_repo",
      message: "Path '../secret.txt' resolves outside repository",
    });
  });

  it("throws a RepoPathError with code outside_repo for a symlink that leaves the repository", async () => {
    const { parent, repo } = await makeRepo();
    await symlink(join(parent, "secret.txt"), join(repo, "leak.txt"));
    const { RepoPathError, assertPathInRepo } = await import(
      "@/lib/audit/tools/path-guard"
    );

    const error = await assertPathInRepo(repo, "leak.txt").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RepoPathError);
    expect(error).toMatchObject({
      name: "RepoPathError",
      code: "outside_repo",
      message: "Path 'leak.txt' resolves outside repository",
    });
  });

  it("lets any other realpath error through, not a RepoPathError", async () => {
    const { repo } = await makeRepo();
    await symlink("loop", join(repo, "loop"));
    const { RepoPathError, assertPathInRepo } = await import(
      "@/lib/audit/tools/path-guard"
    );

    const error = await assertPathInRepo(repo, "loop").catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "ELOOP" });
    expect(error).not.toBeInstanceOf(RepoPathError);
  });
});
