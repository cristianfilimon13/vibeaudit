import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { executeQueryGraph } from "@/lib/audit/tools/executors/query-graph";
import { auditToolDefinitions } from "@/lib/audit/tools/definitions";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";

import { closeAllGraphConnections } from "@/lib/audit/graph/query";
import { getGraphStoreDbPath } from "@/lib/audit/graph/paths";
import { applyGraphSchema, openGraphDb } from "@/lib/audit/graph/sqlite";

const PROJECT_ID = "project-qgraph";

function insertLoginSymbol(db: DatabaseType): void {
  const fId = Number(
    db
      .prepare("INSERT INTO files (path, language, loc, is_test) VALUES (?, ?, ?, ?)")
      .run("src/auth.ts", "typescript", 50, 0).lastInsertRowid
  );
  db.prepare(
    "INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(fId, "login", "function", 1, 30, 1);
}

// Seeds the project's graph store under the stubbed CLONE_BASE_DIR.
async function seedStore(projectId: string): Promise<string> {
  const db = await openGraphDb(projectId);
  insertLoginSymbol(db);
  db.close();
  return getGraphStoreDbPath(projectId);
}

// A graph committed inside the audited repository, at the path the graph used
// to live. The executor must never read it.
async function seedCommittedRepoGraph(repoPath: string): Promise<void> {
  const dir = path.join(repoPath, ".audit-graph");
  await fs.mkdir(dir, { recursive: true });
  const db = new Database(path.join(dir, "graph.sqlite"));
  applyGraphSchema(db);
  insertLoginSymbol(db);
  db.close();
}

describe("query_graph tool definition", () => {
  it("is present in auditToolDefinitions array", () => {
    const tool = auditToolDefinitions.find((t) => t.name === "query_graph");
    expect(tool).toBeDefined();
  });

  it("has cache_control: ephemeral on the last tool (query_graph)", () => {
    const last = auditToolDefinitions[auditToolDefinitions.length - 1];
    expect(last?.name).toBe("query_graph");
    expect((last as { cache_control?: unknown }).cache_control).toEqual({
      type: "ephemeral",
    });
  });

  it("no other tool has cache_control set", () => {
    const others = auditToolDefinitions.slice(0, -1);
    for (const tool of others) {
      expect((tool as { cache_control?: unknown }).cache_control).toBeUndefined();
    }
  });

  it("filtering by name removes query_graph cleanly (runner !hasGraph path)", () => {
    const withoutGraph = auditToolDefinitions.filter((t) => t.name !== "query_graph");
    expect(withoutGraph.find((t) => t.name === "query_graph")).toBeUndefined();
    expect(withoutGraph.length).toBe(auditToolDefinitions.length - 1);
    expect(withoutGraph.map((t) => t.name).sort()).toEqual(["Glob", "Grep", "LS", "Read"]);
  });

  it("runner's filter+map preserves cache_control on new last tool (L3 regression)", () => {
    // Reproduces the exact transform used in src/lib/audit/runner.ts:191-197
    // for the no-graph / null-context paths. After filtering out query_graph,
    // cache_control must be re-applied to the new last tool to keep the
    // tool-registry cache breakpoint alive.
    const sdkTools = auditToolDefinitions
      .filter((t) => t.name !== "query_graph")
      .map((t, i, arr) =>
        i === arr.length - 1
          ? { ...t, cache_control: { type: "ephemeral" as const } }
          : t
      );
    expect(sdkTools.length).toBe(auditToolDefinitions.length - 1);
    const last = sdkTools[sdkTools.length - 1];
    expect((last as { cache_control?: unknown }).cache_control).toEqual({
      type: "ephemeral",
    });
    for (const t of sdkTools.slice(0, -1)) {
      expect((t as { cache_control?: unknown }).cache_control).toBeUndefined();
    }
  });
});

describe("executeQueryGraph", () => {
  let baseDir: string;
  let repoDir: string;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "qgraph-base-"));
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "qgraph-repo-"));
    vi.stubEnv("CLONE_BASE_DIR", baseDir);
  });

  afterEach(async () => {
    closeAllGraphConnections();
    vi.unstubAllEnvs();
    await fs.rm(baseDir, { recursive: true, force: true });
    await fs.rm(repoDir, { recursive: true, force: true });
  });

  it("reads the project's store under <base>/graphs/<id>/ when the repo has no .audit-graph", async () => {
    const graphDbPath = await seedStore(PROJECT_ID);
    expect(graphDbPath).toBe(path.join(baseDir, "graphs", PROJECT_ID, "graph.sqlite"));
    await expect(fs.stat(path.join(repoDir, ".audit-graph"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const out = await executeQueryGraph(
      { action: "find_by_name", args: { name_pattern: "log" } },
      { repoPath: repoDir, graphDbPath }
    );

    expect(out).toContain("query_graph(find_by_name)");
    expect(out).toContain("login");
    expect(out).toContain("| symbol |");
  });

  it("answers with the fallback message when graphDbPath is null, even with a graph committed in the repo", async () => {
    await seedCommittedRepoGraph(repoDir);

    await expect(
      executeQueryGraph(
        { action: "find_by_name", args: { name_pattern: "log" } },
        { repoPath: repoDir, graphDbPath: null }
      )
    ).rejects.toThrow("Graph index unavailable — fall back to Read/Grep");
  });

  it("answers with the fallback message when the store file is missing", async () => {
    await expect(
      executeQueryGraph(
        { action: "find_by_name", args: { name_pattern: "x" } },
        { repoPath: repoDir, graphDbPath: getGraphStoreDbPath(PROJECT_ID) }
      )
    ).rejects.toThrow("Graph index unavailable — fall back to Read/Grep");
  });

  it("throws with valid actions list on invalid action", async () => {
    const graphDbPath = await seedStore(PROJECT_ID);
    await expect(
      executeQueryGraph({ action: "unknown" }, { repoPath: repoDir, graphDbPath })
    ).rejects.toThrow(/invalid 'action'/);
  });

  it("handles missing args gracefully (callers_of needs symbol)", async () => {
    const graphDbPath = await seedStore(PROJECT_ID);
    await expect(
      executeQueryGraph({ action: "callers_of" }, { repoPath: repoDir, graphDbPath })
    ).rejects.toThrow(/symbol/);
  });
});
