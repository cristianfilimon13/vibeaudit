import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ensureGraphStoreDir,
  GRAPH_STORE_DIR_NAME,
  getGraphStoreCrgDir,
  getGraphStoreDbPath,
  getGraphStoreDir,
} from "@/lib/audit/graph/paths";
import { getCloneBaseDir, PROJECT_ID_PATTERN } from "@/lib/repo/base-dir";
import { getCloneBaseDir as getCloneBaseDirFromRepoManager } from "@/lib/github/repo-manager";

const INVALID_IDS = ["", "..", "../p2", "p1/../p2", "a/b", "a\\b", ".", "p 1", "x".repeat(129)];

describe("graph store paths", () => {
  let cloneBase: string;

  beforeEach(async () => {
    cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "graph-store-paths-"));
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(cloneBase, { recursive: true, force: true });
  });

  it("puts the store at <CLONE_BASE_DIR>/graphs/<projectId>", () => {
    expect(GRAPH_STORE_DIR_NAME).toBe("graphs");
    expect(getGraphStoreDir("p1")).toBe(path.join(cloneBase, "graphs", "p1"));
    expect(getGraphStoreDbPath("p1")).toBe(path.join(cloneBase, "graphs", "p1", "graph.sqlite"));
    expect(getGraphStoreCrgDir("p1")).toBe(path.join(cloneBase, "graphs", "p1", "crg"));
  });

  it("builds the path from the project id only", () => {
    expect(getGraphStoreDbPath("p1")).not.toBe(getGraphStoreDbPath("p2"));
    expect(getGraphStoreDbPath("p1")).not.toContain(".audit-graph");
  });

  it("resolves a relative CLONE_BASE_DIR to an absolute path", () => {
    vi.stubEnv("CLONE_BASE_DIR", "./some-base");
    expect(getGraphStoreDir("p1")).toBe(path.resolve("./some-base", "graphs", "p1"));
  });

  it.each(INVALID_IDS)("throws on the invalid project id %j", (id) => {
    expect(() => getGraphStoreDir(id)).toThrow("Invalid project id for graph store");
    expect(() => getGraphStoreDbPath(id)).toThrow("Invalid project id for graph store");
    expect(() => getGraphStoreCrgDir(id)).toThrow("Invalid project id for graph store");
  });

  it("accepts a cuid-style id", () => {
    expect(() => getGraphStoreDbPath("cmabc123xyz_-09")).not.toThrow();
  });

  it("ensureGraphStoreDir creates the store dir and returns it", async () => {
    const dir = await ensureGraphStoreDir("p1");
    expect(dir).toBe(path.join(cloneBase, "graphs", "p1"));
    expect((await fs.stat(dir)).isDirectory()).toBe(true);
    // Idempotent.
    await expect(ensureGraphStoreDir("p1")).resolves.toBe(dir);
  });

  it("ensureGraphStoreDir creates nothing for an invalid id", async () => {
    await expect(ensureGraphStoreDir("../p2")).rejects.toThrow("Invalid project id for graph store");
    await expect(fs.readdir(cloneBase)).resolves.toEqual([]);
  });
});

describe("clone base dir", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("repo-manager re-exports the same getCloneBaseDir", () => {
    expect(getCloneBaseDirFromRepoManager).toBe(getCloneBaseDir);
  });

  it("falls back to ./repos when CLONE_BASE_DIR is empty", () => {
    vi.stubEnv("CLONE_BASE_DIR", "");
    expect(getCloneBaseDir()).toBe(path.resolve("./repos"));
  });

  it("PROJECT_ID_PATTERN accepts one path segment only", () => {
    expect(PROJECT_ID_PATTERN.test("cmabc123")).toBe(true);
    for (const id of INVALID_IDS) expect(PROJECT_ID_PATTERN.test(id)).toBe(false);
  });
});
