// @vitest-environment node
/** The independent element count: glob, graph, none. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { countElementSource } from "@/lib/checklist/element-source";

const FILES = [
  "src/app/api/users/route.ts",
  "src/app/api/items/route.ts",
  "src/app/page.tsx",
  "src/lib/auth.ts",
  ".github/workflows/ci.yml",
];

let repo: string;
let store: string;
let storeDbPath: string;
beforeEach(() => {
  repo = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-element-source-"));
  store = mkdtempSync(path.join(os.tmpdir(), "vibeaudit-element-source-store-"));
  storeDbPath = path.join(store, "graphs", "project_1", "graph.sqlite");
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(store, { recursive: true, force: true });
});

function buildGraph(
  dbPath: string,
  rows: Array<{ path: string; symbols: Array<{ name: string; kind: string }> }>
): void {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec(`CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, language TEXT, loc INTEGER, is_test INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE symbols (id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
                                   start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, exported INTEGER NOT NULL DEFAULT 0);`);
    const insertFile = db.prepare("INSERT INTO files (path) VALUES (?)");
    const insertSymbol = db.prepare(
      "INSERT INTO symbols (file_id, name, kind, start_line, end_line) VALUES (?, ?, ?, 1, 2)"
    );
    for (const row of rows) {
      const fileId = insertFile.run(row.path).lastInsertRowid;
      for (const symbol of row.symbols) insertSymbol.run(fileId, symbol.name, symbol.kind);
    }
  } finally {
    db.close();
  }
}

describe("countElementSource", () => {
  it("glob: one element per walker file that matches", async () => {
    await expect(
      countElementSource(
        { kind: "glob", pattern: "src/app/**/route.ts", countAtCompile: 0 },
        { repoPath: repo, files: FILES, graphDbPath: null }
      )
    ).resolves.toEqual({
      count: 2,
      files: ["src/app/api/items/route.ts", "src/app/api/users/route.ts"],
    });
  });

  it("glob: dot directories kept by the walker count too", async () => {
    await expect(
      countElementSource(
        { kind: "glob", pattern: "**/*.yml", countAtCompile: 0 },
        { repoPath: repo, files: FILES, graphDbPath: null }
      )
    ).resolves.toEqual({ count: 1, files: [".github/workflows/ci.yml"] });
  });

  it("glob: normalization cannot add a path the walker skipped", async () => {
    await expect(
      countElementSource(
        { kind: "glob", pattern: "src/**", countAtCompile: 0 },
        { repoPath: repo, files: ["src\\ignored.ts", "src/ok.ts"], graphDbPath: null }
      )
    ).resolves.toEqual({ count: 1, files: ["src/ok.ts"] });
  });

  it("graph: symbols of the kind in files matching the glob, from the store", async () => {
    buildGraph(storeDbPath, [
      { path: "src/app/api/users/route.ts", symbols: [{ name: "GET", kind: "function" }, { name: "POST", kind: "function" }] },
      { path: "src/app/api/items/route.ts", symbols: [{ name: "GET", kind: "function" }, { name: "Item", kind: "class" }] },
      { path: "src/lib/auth.ts", symbols: [{ name: "requireAuth", kind: "function" }] },
    ]);
    await expect(
      countElementSource(
        { kind: "graph", symbolKind: "function", pathGlob: "src/app/**/route.ts", countAtCompile: 0 },
        { repoPath: repo, files: FILES, graphDbPath: storeDbPath }
      )
    ).resolves.toEqual({
      count: 3,
      files: ["src/app/api/items/route.ts", "src/app/api/users/route.ts"],
    });
  });

  it("graph: drops paths missing from the walker even if the glob matches", async () => {
    const symbols = [{ name: "GET", kind: "function" }];
    buildGraph(storeDbPath, [
      { path: "src/lib/auth.ts", symbols },
      { path: "src/lib/skipped.ts", symbols },
      { path: "/src/lib/auth.ts", symbols },
    ]);
    const source = { kind: "graph" as const, symbolKind: "function", pathGlob: "src/**", countAtCompile: 0 };
    const ctx = { repoPath: repo, files: FILES, graphDbPath: storeDbPath };
    await expect(countElementSource(source, ctx)).resolves.toEqual({ count: 1, files: ["src/lib/auth.ts"] });
    await expect(countElementSource(source, { ...ctx, files: [] })).resolves.toEqual({ count: 0, files: [] });
  });

  it("graph: a store path with no graph DB yet → null (the caller skips LOW_COVERAGE)", async () => {
    await expect(
      countElementSource(
        { kind: "graph", symbolKind: "function", pathGlob: "**/*.ts", countAtCompile: 0 },
        { repoPath: repo, files: FILES, graphDbPath: storeDbPath }
      )
    ).resolves.toBeNull();
  });

  it("graph: no store (graphDbPath null) → null, and a graph inside the repo is never read", async () => {
    buildGraph(path.join(repo, ".audit-graph", "graph.sqlite"), [
      { path: "src/lib/auth.ts", symbols: [{ name: "requireAuth", kind: "function" }] },
    ]);
    await expect(
      countElementSource(
        { kind: "graph", symbolKind: "function", pathGlob: "**/*.ts", countAtCompile: 0 },
        { repoPath: repo, files: FILES, graphDbPath: null }
      )
    ).resolves.toBeNull();
  });

  it("none: zero elements", async () => {
    await expect(
      countElementSource({ kind: "none", countAtCompile: 0 }, { repoPath: repo, files: FILES, graphDbPath: null })
    ).resolves.toEqual({ count: 0, files: [] });
  });
});
