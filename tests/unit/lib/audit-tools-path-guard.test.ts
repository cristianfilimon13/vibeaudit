import { mkdir, mkdtemp, realpath, symlink, writeFile } from "fs/promises";
import { join, sep } from "path";
import { tmpdir } from "os";
import { describe, expect, it } from "vitest";
import { assertPathInRepo, toRepoRelative } from "@/lib/audit/tools/path-guard";

describe("audit tool path guard", () => {
  it("allows files inside the repository", async () => {
    const repo = await mkdtemp(join(tmpdir(), "vibeaudit-repo-"));
    await writeFile(join(repo, "file.ts"), "const ok = true;\n");

    await expect(assertPathInRepo(repo, "file.ts")).resolves.toBe(
      await realpath(join(repo, "file.ts"))
    );
  });

  it("blocks parent traversal outside the repository", async () => {
    const parent = await mkdtemp(join(tmpdir(), "vibeaudit-parent-"));
    const repo = join(parent, "repo");
    await import("fs/promises").then((fs) => fs.mkdir(repo));
    await writeFile(join(parent, "secret.txt"), "nope");

    await expect(assertPathInRepo(repo, "../secret.txt")).rejects.toThrow(
      "outside repository"
    );
  });

  it("allows absolute paths that resolve inside the repository", async () => {
    const repo = await mkdtemp(join(tmpdir(), "vibeaudit-abs-"));
    const file = join(repo, "inside.ts");
    await writeFile(file, "ok");

    await expect(assertPathInRepo(repo, file)).resolves.toBe(await realpath(file));
  });

  it("allows the repository root itself", async () => {
    const repo = await mkdtemp(join(tmpdir(), "vibeaudit-root-"));
    await expect(assertPathInRepo(repo, ".")).resolves.toBe(await realpath(repo));
  });

  it("blocks absolute paths outside the repository", async () => {
    const repo = await mkdtemp(join(tmpdir(), "vibeaudit-etc-"));
    await expect(assertPathInRepo(repo, "/etc/passwd")).rejects.toThrow(
      "outside repository"
    );
  });

  it("blocks symlinks that resolve outside the repository", async () => {
    const parent = await mkdtemp(join(tmpdir(), "vibeaudit-symlink-"));
    const repo = join(parent, "repo");
    await import("fs/promises").then((fs) => fs.mkdir(repo));
    const outside = join(parent, "outside.txt");
    await writeFile(outside, "nope");
    await symlink(outside, join(repo, "outside-link.txt"));

    await expect(assertPathInRepo(repo, "outside-link.txt")).rejects.toThrow(
      "outside repository"
    );
  });

  it("allows symlinks that resolve inside the repository", async () => {
    const repo = await mkdtemp(join(tmpdir(), "vibeaudit-inner-link-"));
    await mkdir(join(repo, "actual"));
    await writeFile(join(repo, "actual", "file.ts"), "ok");
    await symlink(join(repo, "actual", "file.ts"), join(repo, "inside-link.ts"));

    await expect(assertPathInRepo(repo, "inside-link.ts")).resolves.toBe(
      await realpath(join(repo, "actual", "file.ts"))
    );
  });

  it("returns a clear error for missing paths", async () => {
    const repo = await mkdtemp(join(tmpdir(), "vibeaudit-missing-"));
    await expect(assertPathInRepo(repo, "missing.ts")).rejects.toThrow(
      "does not exist"
    );
  });

  it("rejects Windows-style separators on macOS to avoid ambiguity", async () => {
    const repo = await mkdtemp(join(tmpdir(), "vibeaudit-windows-"));
    await expect(assertPathInRepo(repo, "..\\secret.txt")).rejects.toThrow(
      "unsupported separators"
    );
  });
});

describe("toRepoRelative", () => {
  it("returns '.' when the resolved path is the repo root itself", () => {
    expect(toRepoRelative("/tmp/repo", "/tmp/repo")).toBe(".");
  });

  it("returns the relative path for a file inside the repo", () => {
    expect(toRepoRelative("/tmp/repo", join("/tmp/repo", "src", "index.ts"))).toBe(
      "src/index.ts"
    );
  });

  it("normalizes platform separators to forward slashes", () => {
    const nested = ["src", "lib", "util.ts"].join(sep);
    expect(toRepoRelative("/tmp/repo", join("/tmp/repo", nested))).toBe(
      "src/lib/util.ts"
    );
  });

  it("keeps a single top-level file relative without a leading slash", () => {
    expect(toRepoRelative("/tmp/repo", join("/tmp/repo", "README.md"))).toBe(
      "README.md"
    );
  });
});
