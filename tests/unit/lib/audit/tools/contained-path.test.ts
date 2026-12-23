import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const warnMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: { warn: warnMock, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { resolveContainedPath } from "@/lib/audit/tools/contained-path";

describe("resolveContainedPath", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
    );
  });

  // The repository sits two levels below `parent`, so `../../` reaches a
  // sibling tree that lives outside it.
  async function makeRepo() {
    const parent = await mkdtemp(path.join(os.tmpdir(), "vibeaudit-contained-"));
    tempDirs.push(parent);
    const repoPath = path.join(parent, "work", "repo");
    await mkdir(path.join(repoPath, "src"), { recursive: true });
    await writeFile(path.join(repoPath, "src", "a.ts"), "export const a = 1;\n");
    await mkdir(path.join(parent, "etc"));
    await writeFile(path.join(parent, "etc", "passwd"), "root:x:0:0\n");
    await mkdir(path.join(parent, "outside-dir"));
    await writeFile(path.join(parent, "outside-dir", "secret.ts"), "TOKEN=outside\n");
    return { parent, repoPath };
  }

  it("resolves a file inside the repository to its real path", async () => {
    const { repoPath } = await makeRepo();

    await expect(resolveContainedPath(repoPath, "src/a.ts")).resolves.toEqual({
      ok: true,
      realPath: await realpath(path.join(repoPath, "src", "a.ts")),
    });
  });

  it("keeps a model path with a leading slash relative to the repository", async () => {
    const { repoPath } = await makeRepo();

    await expect(resolveContainedPath(repoPath, "/src/a.ts")).resolves.toEqual({
      ok: true,
      realPath: await realpath(path.join(repoPath, "src", "a.ts")),
    });
  });

  it("resolves a symlink that stays inside the repository", async () => {
    const { repoPath } = await makeRepo();
    await symlink("a.ts", path.join(repoPath, "src", "alias.ts"));

    await expect(resolveContainedPath(repoPath, "src/alias.ts")).resolves.toEqual({
      ok: true,
      realPath: await realpath(path.join(repoPath, "src", "a.ts")),
    });
  });

  it("refuses ../../etc/passwd as outside", async () => {
    const { repoPath } = await makeRepo();

    await expect(resolveContainedPath(repoPath, "../../etc/passwd")).resolves.toEqual({
      ok: false,
      reason: "outside",
    });
  });

  it("refuses a ../ path whose target does not exist as outside", async () => {
    const { repoPath } = await makeRepo();

    await expect(resolveContainedPath(repoPath, "../../etc/shadow")).resolves.toEqual({
      ok: false,
      reason: "outside",
    });
  });

  it("refuses a symlink that resolves outside the repository as outside", async () => {
    const { parent, repoPath } = await makeRepo();
    await symlink(
      path.join(parent, "outside-dir", "secret.ts"),
      path.join(repoPath, "src", "leak.ts")
    );

    await expect(resolveContainedPath(repoPath, "src/leak.ts")).resolves.toEqual({
      ok: false,
      reason: "outside",
    });
  });

  it("reports a missing file inside the repository as missing", async () => {
    const { repoPath } = await makeRepo();

    await expect(resolveContainedPath(repoPath, "src/missing.ts")).resolves.toEqual({
      ok: false,
      reason: "missing",
    });
    await expect(resolveContainedPath(repoPath, "src/nope/deep.ts")).resolves.toEqual({
      ok: false,
      reason: "missing",
    });
    expect(warnMock).not.toHaveBeenCalled();
  });

  it("resolves a file under a folder whose name starts with '..', inside the repository", async () => {
    const { repoPath } = await makeRepo();
    await mkdir(path.join(repoPath, "..config"));
    await writeFile(path.join(repoPath, "..config", "app.ts"), "export {};\n");

    await expect(resolveContainedPath(repoPath, "..config/app.ts")).resolves.toEqual({
      ok: true,
      realPath: await realpath(path.join(repoPath, "..config", "app.ts")),
    });
  });

  it("reports a missing file under a folder whose name starts with '..' as missing, not outside", async () => {
    const { repoPath } = await makeRepo();
    await mkdir(path.join(repoPath, "..config"));

    await expect(resolveContainedPath(repoPath, "..config/missing.ts")).resolves.toEqual({
      ok: false,
      reason: "missing",
    });
    expect(warnMock).not.toHaveBeenCalled();
  });

  it("resolves a file inside a repository given by a relative path", async () => {
    const { repoPath } = await makeRepo();
    const relativeRepoPath = path.relative(process.cwd(), repoPath);

    await expect(resolveContainedPath(relativeRepoPath, "src/a.ts")).resolves.toEqual({
      ok: true,
      realPath: await realpath(path.join(repoPath, "src", "a.ts")),
    });
  });

  it("refuses a new path under a directory symlink that leaves the repository as outside", async () => {
    const { parent, repoPath } = await makeRepo();
    await symlink(path.join(parent, "outside-dir"), path.join(repoPath, "vendor"));

    await expect(resolveContainedPath(repoPath, "vendor/new.ts")).resolves.toEqual({
      ok: false,
      reason: "outside",
    });
    await expect(resolveContainedPath(repoPath, "vendor/nested/new.ts")).resolves.toEqual({
      ok: false,
      reason: "outside",
    });
  });

  it("refuses a backslash separator as unsupported", async () => {
    const { repoPath } = await makeRepo();

    await expect(resolveContainedPath(repoPath, "a\\b")).resolves.toEqual({
      ok: false,
      reason: "unsupported",
    });
  });

  it("checks the separator of the candidate only, never of the repository path", async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), "vibeaudit-contained-"));
    tempDirs.push(parent);
    // A backslash is a legal character in a POSIX folder name.
    const repoPath = path.join(parent, "base\\dir", "repo");
    await mkdir(path.join(repoPath, "src"), { recursive: true });
    await writeFile(path.join(repoPath, "src", "a.ts"), "export const a = 1;\n");
    await writeFile(path.join(parent, "secret.ts"), "TOKEN=outside\n");

    await expect(resolveContainedPath(repoPath, "src/a.ts")).resolves.toEqual({
      ok: true,
      realPath: await realpath(path.join(repoPath, "src", "a.ts")),
    });
    await expect(resolveContainedPath(repoPath, "src/gone.ts")).resolves.toEqual({ ok: false, reason: "missing" });
    await expect(resolveContainedPath(repoPath, "../../secret.ts")).resolves.toEqual({ ok: false, reason: "outside" });
    await expect(resolveContainedPath(repoPath, "src\\a.ts")).resolves.toEqual({ ok: false, reason: "unsupported" });
    // A backslash candidate stays unsupported even when it climbs back into the repository.
    await expect(resolveContainedPath(repoPath, "../../base\\dir/repo/src/a.ts")).resolves.toEqual({
      ok: false,
      reason: "unsupported",
    });
  });

  it("reports a symlink loop as missing and logs a warning", async () => {
    const { repoPath } = await makeRepo();
    await symlink("loop", path.join(repoPath, "loop"));

    await expect(resolveContainedPath(repoPath, "loop")).resolves.toEqual({
      ok: false,
      reason: "missing",
    });
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith(
      "contained_path_resolve_failed",
      expect.objectContaining({ candidate: "loop", code: "ELOOP" })
    );
  });

  it("reports every path as missing when the repository root does not exist, with a warning", async () => {
    const { parent } = await makeRepo();
    const repoPath = path.join(parent, "gone");

    await expect(resolveContainedPath(repoPath, "src/a.ts")).resolves.toEqual({
      ok: false,
      reason: "missing",
    });
    expect(warnMock).toHaveBeenCalledWith(
      "contained_path_resolve_failed",
      expect.objectContaining({ candidate: "src/a.ts", code: "ENOENT" })
    );
  });
});
