// @vitest-environment node
/**
 * The trial copy: only walker files, inside
 * `<CLONE_BASE_DIR>/checklist-trials/<versionId>/`, the real tree untouched,
 * disposed on failure, stale copies purged.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  assertSafeRelativePath,
  createTrialCopy,
  purgeStaleTrialCopies,
  resolveInside,
  resolveInsideReal,
  UnsafePathError,
} from "@/lib/checklist/compile/trial-copy";

let base: string;
let repo: string;
let previousCloneBase: string | undefined;

function write(rel: string, content: string): void {
  const full = path.join(repo, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

beforeEach(() => {
  base = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-trial-base-"));
  repo = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-trial-repo-"));
  previousCloneBase = process.env.CLONE_BASE_DIR;
  process.env.CLONE_BASE_DIR = base;
  write("src/app/route.ts", "export async function GET() {}\n");
  write("src/lib/auth.ts", "export function requireAuth() {}\n");
  write("node_modules/pkg/index.js", "ignored\n");
});

afterEach(() => {
  if (previousCloneBase === undefined) delete process.env.CLONE_BASE_DIR;
  else process.env.CLONE_BASE_DIR = previousCloneBase;
  rmSync(base, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

describe("createTrialCopy", () => {
  it("copies only the selected files under checklist-trials/<versionId> and leaves the real tree alone", async () => {
    const copy = await createTrialCopy(repo, ["src/app/route.ts", "./src/lib/auth.ts"], "ver_1");
    try {
      expect(copy.dir).toBe(path.join(path.resolve(base), "checklist-trials", "ver_1"));
      expect(readFileSync(path.join(copy.dir, "src/app/route.ts"), "utf8")).toContain("GET");
      expect(existsSync(path.join(copy.dir, "src/lib/auth.ts"))).toBe(true);
      expect(existsSync(path.join(copy.dir, "node_modules"))).toBe(false);

      writeFileSync(path.join(copy.dir, "src/app/route.ts"), "mutant\n");
      expect(readFileSync(path.join(repo, "src/app/route.ts"), "utf8")).toBe("export async function GET() {}\n");
    } finally {
      await copy.dispose();
    }
    expect(existsSync(copy.dir)).toBe(false);
    await expect(copy.dispose()).resolves.toBeUndefined();
  });

  it("starts from a clean dir when a leftover with the same versionId exists", async () => {
    const leftover = path.join(base, "checklist-trials", "ver_1");
    mkdirSync(leftover, { recursive: true });
    writeFileSync(path.join(leftover, "stale.ts"), "old mutant\n");
    const copy = await createTrialCopy(repo, ["src/app/route.ts"], "ver_1");
    try {
      expect(readdirSync(copy.dir)).toEqual(["src"]);
    } finally {
      await copy.dispose();
    }
  });

  it("disposes the partial copy and throws when a file escapes the repo", async () => {
    await expect(createTrialCopy(repo, ["src/app/route.ts", "../outside.ts"], "ver_2")).rejects.toThrow(
      UnsafePathError
    );
    expect(existsSync(path.join(base, "checklist-trials", "ver_2"))).toBe(false);
  });

  it("refuses a symlink that resolves outside the repo", async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-trial-outside-"));
    try {
      writeFileSync(path.join(outside, "secret.txt"), "secret\n");
      symlinkSync(path.join(outside, "secret.txt"), path.join(repo, "link.txt"));
      await expect(createTrialCopy(repo, ["link.txt"], "ver_3")).rejects.toThrow(UnsafePathError);
      expect(existsSync(path.join(base, "checklist-trials", "ver_3"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("rejects a versionId that is not one path segment", async () => {
    await expect(createTrialCopy(repo, [], "../escape")).rejects.toThrow(/invalid versionId/);
  });

  it("the caller's finally disposes the copy when the work fails", async () => {
    let dir = "";
    await expect(
      (async () => {
        const copy = await createTrialCopy(repo, ["src/app/route.ts"], "ver_4");
        dir = copy.dir;
        try {
          throw new Error("validator crashed");
        } finally {
          await copy.dispose();
        }
      })()
    ).rejects.toThrow("validator crashed");
    expect(existsSync(dir)).toBe(false);
  });
});

describe("purgeStaleTrialCopies", () => {
  it("removes trial dirs older than the threshold and returns the count", async () => {
    const root = path.join(base, "checklist-trials");
    for (const name of ["old_a", "old_b", "fresh"]) mkdirSync(path.join(root, name), { recursive: true });
    const dayAgo = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    utimesSync(path.join(root, "old_a"), dayAgo, dayAgo);
    utimesSync(path.join(root, "old_b"), dayAgo, dayAgo);

    await expect(purgeStaleTrialCopies(24 * 60 * 60 * 1000)).resolves.toBe(2);
    expect(readdirSync(root)).toEqual(["fresh"]);
  });

  it("returns 0 when there is no trial root", async () => {
    await expect(purgeStaleTrialCopies(0)).resolves.toBe(0);
  });
});

describe("path guards", () => {
  it.each(["../x", "a/../../x", "/etc/passwd", "", "a//b", "C:/x"])("rejects %j", (bad) => {
    expect(() => assertSafeRelativePath(bad)).toThrow(UnsafePathError);
  });

  it("normalizes a safe path and resolves it inside the root", () => {
    expect(assertSafeRelativePath("./src\\a.ts")).toBe("src/a.ts");
    expect(resolveInside("/tmp/root", "src/a.ts")).toBe(path.join("/tmp/root", "src/a.ts"));
  });
});

describe("resolveInsideReal", () => {
  let outside: string;
  beforeEach(() => {
    outside = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-trial-outside-"));
    writeFileSync(path.join(outside, "secret.txt"), "secret\n");
  });
  afterEach(() => {
    rmSync(outside, { recursive: true, force: true });
  });

  it("returns the real path of a file inside the root", async () => {
    await expect(resolveInsideReal(repo, "./src/app/route.ts")).resolves.toBe(
      realpathSync(path.join(repo, "src/app/route.ts"))
    );
  });

  it("refuses a committed symlink that leads out of the root", async () => {
    symlinkSync(path.join(outside, "secret.txt"), path.join(repo, "link.txt"));
    await expect(resolveInsideReal(repo, "link.txt")).rejects.toThrow(UnsafePathError);
  });

  it("refuses a new path under a directory symlink that leads out of the root", async () => {
    symlinkSync(outside, path.join(repo, "linked"));
    await expect(resolveInsideReal(repo, "linked/new.txt")).rejects.toThrow(UnsafePathError);
  });

  it("refuses a .. path before it touches the disk", async () => {
    await expect(resolveInsideReal(repo, "../x")).rejects.toThrow(UnsafePathError);
  });

  it("returns the lexical path of a missing file, so the caller's read fails with ENOENT", async () => {
    await expect(resolveInsideReal(repo, "src/missing.ts")).resolves.toBe(path.join(repo, "src/missing.ts"));
  });
});
