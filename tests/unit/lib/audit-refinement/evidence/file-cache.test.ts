import fsSync from "node:fs";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readFileMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    default: actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => readFileMock(...args),
  };
});

import {
  MAX_FILE_CACHE_BYTES,
  readSmallFileCached,
} from "@/lib/audit/refinement/rules/evidence/file-cache";
import { lineContainsSignalRule } from "@/lib/audit/refinement/rules/evidence/line-contains-signal";
import { lineExistsRule } from "@/lib/audit/refinement/rules/evidence/line-exists";
import { buildContext, buildFinding } from "../test-helpers";

describe("evidence file cache", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    readFileMock.mockImplementation(async (filePath: fsSync.PathOrFileDescriptor) =>
      fsSync.readFileSync(filePath, "utf8")
    );
  });

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map(async (dir) => {
        const { rm } = await import("node:fs/promises");
        await rm(dir, { recursive: true, force: true });
      })
    );
  });

  it("reuses the same disk read across evidence rules", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-cache-"));
    tempDirs.push(repoPath);
    await mkdir(path.join(repoPath, "src"));
    await writeFile(
      path.join(repoPath, "src/demo.ts"),
      "alpha\nbeta\nSignal finding is present near the line\n"
    );
    const ctx = buildContext({
      repoPath,
      findings: [
        buildFinding({
          filePath: "src/demo.ts",
          lineNumber: 3,
          title: "Signal finding",
          description: "Signal is present near the line",
        }),
      ],
    });

    await lineExistsRule.run(ctx);
    await lineContainsSignalRule.run(ctx);

    expect(readFileMock).toHaveBeenCalledTimes(1);
  });

  it("keys the cache on the real path, so two paths to one file read it once", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-cache-"));
    tempDirs.push(repoPath);
    await mkdir(path.join(repoPath, "src"));
    await writeFile(path.join(repoPath, "src/demo.ts"), "alpha\nbeta\n");
    // An in-repo alias of the same file.
    await symlink("demo.ts", path.join(repoPath, "src/alias.ts"));
    const ctx = buildContext({
      repoPath,
      findings: [
        buildFinding({ id: "finding-1", filePath: "src/demo.ts", lineNumber: 1 }),
        buildFinding({ id: "finding-2", filePath: "src/alias.ts", lineNumber: 2 }),
      ],
    });

    await lineExistsRule.run(ctx);

    expect(readFileMock).toHaveBeenCalledTimes(1);
    expect([...(ctx.fileCache?.keys() ?? [])]).toEqual([
      await realpath(path.join(repoPath, "src/demo.ts")),
    ]);
  });

  it("never reads a file behind a symlink that leaves the repository", async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-cache-"));
    tempDirs.push(parent);
    const repoPath = path.join(parent, "repo");
    await mkdir(repoPath);
    const outsideFile = path.join(parent, "secret.txt");
    await writeFile(outsideFile, "TOKEN=outside\n");
    await symlink(outsideFile, path.join(repoPath, "leak.ts"));
    const ctx = buildContext({
      repoPath,
      findings: [
        buildFinding({
          filePath: "leak.ts",
          lineNumber: 1,
          title: "Token exposed",
          description: "Token is visible near the line",
        }),
      ],
    });

    await lineExistsRule.run(ctx);
    await lineContainsSignalRule.run(ctx);

    expect(readFileMock).not.toHaveBeenCalled();
    expect(ctx.fileCache?.size).toBe(0);
  });

  it("returns null without a read for a path outside the repository", async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-cache-"));
    tempDirs.push(parent);
    const repoPath = path.join(parent, "repo");
    await mkdir(repoPath);
    await writeFile(path.join(parent, "x"), "outside\n");

    const cached = buildContext({ repoPath, fileCache: new Map() });
    await expect(readSmallFileCached(cached, "../x")).resolves.toBeNull();
    const uncached = buildContext({ repoPath, fileCache: undefined });
    await expect(readSmallFileCached(uncached, "../x")).resolves.toBeNull();

    expect(readFileMock).not.toHaveBeenCalled();
    expect(cached.fileCache?.size).toBe(0);
  });

  it("reads a model path with a leading slash relative to the repository", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-cache-"));
    tempDirs.push(repoPath);
    await mkdir(path.join(repoPath, "src"));
    await writeFile(path.join(repoPath, "src/a.ts"), "inside\n");
    const ctx = buildContext({ repoPath, fileCache: new Map() });

    await expect(readSmallFileCached(ctx, "/src/a.ts")).resolves.toBe("inside\n");
    expect(ctx.fileCache?.has(await realpath(path.join(repoPath, "src/a.ts")))).toBe(true);
  });

  it("caches null results for unreadable files", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-cache-"));
    tempDirs.push(repoPath);
    await writeFile(path.join(repoPath, "locked.ts"), "unreadable");
    readFileMock.mockImplementation(async () => {
      throw new Error("boom");
    });
    const ctx = buildContext({ repoPath, fileCache: new Map() });

    await expect(readSmallFileCached(ctx, "locked.ts")).resolves.toBeNull();
    await expect(readSmallFileCached(ctx, "locked.ts")).resolves.toBeNull();

    expect(readFileMock).toHaveBeenCalledTimes(1);
    const realFilePath = await realpath(path.join(repoPath, "locked.ts"));
    expect(ctx.fileCache?.has(realFilePath)).toBe(true);
    expect(ctx.fileCache?.get(realFilePath)).toBeNull();
  });

  it("skips caching once the pipeline cache budget is exceeded", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "audit-refinement-cache-"));
    tempDirs.push(repoPath);
    await writeFile(path.join(repoPath, "new.ts"), "small content");
    const ctx = buildContext({
      repoPath,
      fileCache: new Map([
        ["/repo/already-cached.ts", "x".repeat(MAX_FILE_CACHE_BYTES)],
      ]),
    });

    await expect(readSmallFileCached(ctx, "new.ts")).resolves.toBe("small content");
    await expect(readSmallFileCached(ctx, "new.ts")).resolves.toBe("small content");

    expect(readFileMock).toHaveBeenCalledTimes(2);
    expect(ctx.fileCache?.has(await realpath(path.join(repoPath, "new.ts")))).toBe(false);
  });
});
