import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Database as DatabaseType } from "better-sqlite3";

import {
  closeAllGraphConnections,
  GraphDbNotFoundError,
  queryGraphStore,
} from "@/lib/audit/graph/query";
import { getGraphStoreDbPath, removeGraphStoreDir } from "@/lib/audit/graph/paths";
import { openGraphDb } from "@/lib/audit/graph/sqlite";

const PROJECT_ID = "p1";

function seedFixture(db: DatabaseType): void {

  // Files (2 src, 1 test)
  const insertFile = db.prepare(
    "INSERT INTO files (path, language, loc, is_test) VALUES (?, ?, ?, ?)"
  );
  const fAuth = Number(insertFile.run("src/auth.ts", "typescript", 100, 0).lastInsertRowid);
  const fUtil = Number(insertFile.run("src/util.ts", "typescript", 50, 0).lastInsertRowid);
  const fTest = Number(insertFile.run("tests/auth.test.ts", "typescript", 40, 1).lastInsertRowid);

  const insertSym = db.prepare(
    "INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, ?, ?, ?, ?)"
  );
  const login = Number(insertSym.run(fAuth, "login", "function", 10, 30, 1).lastInsertRowid);
  const logout = Number(insertSym.run(fAuth, "logout", "function", 35, 50, 1).lastInsertRowid);
  const helper = Number(insertSym.run(fUtil, "helper", "function", 1, 10, 0).lastInsertRowid);
  const testLogin = Number(insertSym.run(fTest, "testLogin", "function", 5, 25, 0).lastInsertRowid);

  const insertEdge = db.prepare(
    "INSERT INTO edges (src_symbol_id, dst_symbol_id, kind) VALUES (?, ?, ?)"
  );
  // login is called from logout and from testLogin (2 callers)
  insertEdge.run(logout, login, "call");
  insertEdge.run(testLogin, login, "call");
  // login calls helper
  insertEdge.run(login, helper, "call");
  // testLogin covers login
  insertEdge.run(testLogin, login, "test_covers");

  // co_change pair: auth + util
  db.prepare(
    "INSERT INTO co_change (file_a_id, file_b_id, count, last_commit) VALUES (?, ?, ?, ?)"
  ).run(Math.min(fAuth, fUtil), Math.max(fAuth, fUtil), 7, "abc123");

  db.close();
}

describe("queryGraphStore", () => {
  let cloneBase: string;
  let dbPath: string;

  beforeEach(async () => {
    cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "query-graph-"));
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);
    seedFixture(await openGraphDb(PROJECT_ID));
    dbPath = getGraphStoreDbPath(PROJECT_ID);
  });

  afterEach(async () => {
    closeAllGraphConnections();
    vi.unstubAllEnvs();
    await fs.rm(cloneBase, { recursive: true, force: true });
  });

  it("callers_of returns 2 callers for 'login'", async () => {
    const out = await queryGraphStore(dbPath, { action: "callers_of", args: { symbol: "login" } });
    expect(out.rows.length).toBe(2);
    expect(out.truncated).toBe(false);
  });

  it("callees_of returns 1 callee for 'login'", async () => {
    const out = await queryGraphStore(dbPath, { action: "callees_of", args: { symbol: "login" } });
    expect(out.rows.length).toBe(1);
  });

  it("untested_hotspots returns non-test files with no test_covers", async () => {
    const out = await queryGraphStore(dbPath, { action: "untested_hotspots", args: {} });
    const files = out.rows.map((r) => (r as { file: string }).file);
    expect(files).toContain("src/util.ts");
    expect(files).not.toContain("src/auth.ts");
  });

  it("bridges returns symbols sorted by degree desc", async () => {
    const out = await queryGraphStore(dbPath, { action: "bridges", args: { limit: 5 } });
    expect(out.rows[0]).toBeDefined();
    expect((out.rows[0] as { symbol: string }).symbol).toBe("login");
  });

  it("co_change_partners returns partners with counts", async () => {
    const out = await queryGraphStore(dbPath, {
      action: "co_change_partners",
      args: { file: "src/auth.ts" },
    });
    expect(out.rows.length).toBe(1);
    expect((out.rows[0] as { partner: string; count: number }).partner).toBe("src/util.ts");
    expect((out.rows[0] as { partner: string; count: number }).count).toBe(7);
  });

  it("co_change_partners returns empty when no pairs", async () => {
    const out = await queryGraphStore(dbPath, {
      action: "co_change_partners",
      args: { file: "src/missing.ts" },
    });
    expect(out.rows).toEqual([]);
    expect(out.truncated).toBe(false);
  });

  it("find_by_name does case-insensitive substring match", async () => {
    const out = await queryGraphStore(dbPath, {
      action: "find_by_name",
      args: { name_pattern: "log" },
    });
    const names = out.rows.map((r) => (r as { symbol: string }).symbol).sort();
    expect(names).toEqual(["login", "logout", "testLogin"]);
  });

  it("find_by_name respects kind filter", async () => {
    const out = await queryGraphStore(dbPath, {
      action: "find_by_name",
      args: { name_pattern: "log", kind: "function" },
    });
    expect(out.rows.length).toBe(3);
  });

  it("limit > MAX_LIMIT is clamped to 100", async () => {
    const out = await queryGraphStore(dbPath, {
      action: "find_by_name",
      args: { name_pattern: "l", limit: 200 },
    });
    expect(out.rows.length).toBeLessThanOrEqual(100);
  });

  it("truncated:true when more rows than limit", async () => {
    const out = await queryGraphStore(dbPath, {
      action: "find_by_name",
      args: { name_pattern: "l", limit: 1 },
    });
    expect(out.rows.length).toBe(1);
    expect(out.truncated).toBe(true);
  });

  it("missing args raise descriptive error", async () => {
    await expect(
      queryGraphStore(dbPath, { action: "callers_of", args: {} })
    ).rejects.toThrow(/symbol/);
  });

  it("throws GraphDbNotFoundError when the project's store is missing", async () => {
    await expect(
      queryGraphStore(getGraphStoreDbPath("p2"), {
        action: "find_by_name",
        args: { name_pattern: "x" },
      })
    ).rejects.toBeInstanceOf(GraphDbNotFoundError);
    // Reading never creates the store.
    await expect(fs.readdir(path.join(cloneBase, "graphs"))).resolves.toEqual([PROJECT_ID]);
  });

  describe("after a full index rebuilt the store", () => {
    const findLogout = { action: "find_by_name" as const, args: { name_pattern: "logout" } };
    const findRebuilt = { action: "find_by_name" as const, args: { name_pattern: "rebuilt" } };

    it("reads the new store, not the file the pooled connection opened", async () => {
      // A query warms the pool on the first store.
      expect((await queryGraphStore(dbPath, findLogout)).rows).toHaveLength(1);

      // What a full index does: remove the store, then build a new one.
      await removeGraphStoreDir(PROJECT_ID);
      const rebuilt = await openGraphDb(PROJECT_ID);
      const file = Number(
        rebuilt.prepare("INSERT INTO files (path, language, loc, is_test) VALUES (?, ?, ?, ?)").run("src/new.ts", "typescript", 10, 0)
          .lastInsertRowid
      );
      rebuilt
        .prepare("INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, ?, ?, ?, ?)")
        .run(file, "rebuilt", "function", 1, 5, 1);
      rebuilt.close();

      expect((await queryGraphStore(dbPath, findRebuilt)).rows).toHaveLength(1);
      expect((await queryGraphStore(dbPath, findLogout)).rows).toHaveLength(0);
    });

    it("throws GraphDbNotFoundError while the store is removed, instead of reading the old file", async () => {
      expect((await queryGraphStore(dbPath, findLogout)).rows).toHaveLength(1);

      await removeGraphStoreDir(PROJECT_ID);

      await expect(queryGraphStore(dbPath, findLogout)).rejects.toBeInstanceOf(GraphDbNotFoundError);
    });

    it("throws GraphDbNotFoundError when the store cannot be read, and drops the pooled handle", async () => {
      expect((await queryGraphStore(dbPath, findLogout)).rows).toHaveLength(1);

      // A stat that fails with something other than ENOENT (here ELOOP; EACCES
      // in the field) reads as a missing store, like a failed open.
      await fs.rm(dbPath);
      await fs.symlink(path.basename(dbPath), dbPath);

      await expect(queryGraphStore(dbPath, findLogout)).rejects.toBeInstanceOf(GraphDbNotFoundError);
      await fs.rm(dbPath);
      await expect(queryGraphStore(dbPath, findLogout)).rejects.toBeInstanceOf(GraphDbNotFoundError);
    });
  });
});
