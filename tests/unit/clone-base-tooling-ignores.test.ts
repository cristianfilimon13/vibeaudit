// @vitest-environment node
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { ESLint } from "eslint";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The workers write GitHub clones and filesystem working copies under the clone
 * base: CLONE_BASE_DIR, else `./repos` (gitignored as `/repos/`). That folder is
 * inside the app's checkout, and a filesystem project of this repo copies the
 * whole app into `repos/fs/<projectId>`. The type check and the lint must skip
 * it, or `npm run check` reports the copy's errors as the app's.
 */
const ROOT = process.cwd();

describe("the default clone base stays out of the tooling", () => {
  describe("tsc", () => {
    // A real file in a clone, so the check asks the compiler which files the
    // project reads, not which strings the config holds.
    const probeDir = join(ROOT, "repos", "fs", `tooling-probe-${process.pid}`);
    const probeFile = join(probeDir, "src", "probe.ts");

    beforeAll(() => {
      mkdirSync(dirname(probeFile), { recursive: true });
      writeFileSync(probeFile, "export const broken: number = 'not a number';\n");
    });

    afterAll(() => {
      rmSync(probeDir, { recursive: true, force: true });
    });

    it("reads the app and skips the clone base", () => {
      const configPath = join(ROOT, "tsconfig.json");
      const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
      expect(error).toBeUndefined();

      const parsed = ts.parseJsonConfigFileContent(config, ts.sys, ROOT, undefined, configPath);
      const files = parsed.fileNames.map((file) => resolve(file));

      expect(files).toContain(join(ROOT, "src/lib/github/repo-manager.ts"));
      expect(files).not.toContain(probeFile);
      expect(files.filter((file) => file.startsWith(join(ROOT, "repos") + sep))).toEqual([]);
    });
  });

  it("eslint ignores files under repos", async () => {
    const eslint = new ESLint({ cwd: ROOT });
    expect(await eslint.isPathIgnored(join(ROOT, "repos/fs/some-project/src/app.ts"))).toBe(true);
  }, 30_000);
});

/**
 * A git worktree of this repo lives in `worktrees/<name>`. The root-anchored
 * excludes (`tests`, `.next/**`) do not reach inside it, so the app's check
 * reported the errors of another checkout. A worktree runs its own check.
 */
describe("the git worktrees stay out of the tooling", () => {
  describe("tsc", () => {
    const probeDir = join(ROOT, "worktrees", `tooling-probe-${process.pid}`);
    const probeFile = join(probeDir, "tests", "unit", "probe.ts");

    beforeAll(() => {
      mkdirSync(dirname(probeFile), { recursive: true });
      writeFileSync(probeFile, "export const broken: number = 'not a number';\n");
    });

    afterAll(() => {
      rmSync(probeDir, { recursive: true, force: true });
    });

    it("reads the app and skips the worktrees", () => {
      const configPath = join(ROOT, "tsconfig.json");
      const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
      expect(error).toBeUndefined();

      const parsed = ts.parseJsonConfigFileContent(config, ts.sys, ROOT, undefined, configPath);
      const files = parsed.fileNames.map((file) => resolve(file));

      expect(files).toContain(join(ROOT, "src/lib/github/repo-manager.ts"));
      expect(files.filter((file) => file.startsWith(join(ROOT, "worktrees") + sep))).toEqual([]);
    });
  });

  it("eslint ignores the source and the build output of a worktree", async () => {
    const eslint = new ESLint({ cwd: ROOT });
    expect(await eslint.isPathIgnored(join(ROOT, "worktrees/some-branch/src/app.ts"))).toBe(true);
    expect(await eslint.isPathIgnored(join(ROOT, "worktrees/some-branch/.next/server/a.js"))).toBe(true);
  }, 30_000);
});
