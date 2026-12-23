import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({ log: logMock }));

import {
  applyGraphSchema,
  GRAPH_SCHEMA_VERSION,
  getGraphMeta,
  isGraphStoreCurrent,
  openGraphDb,
  setGraphMeta,
} from "@/lib/audit/graph/sqlite";
import { getGraphStoreDbPath, getGraphStoreDir } from "@/lib/audit/graph/paths";

const PROJECT_ID = "p1";

const EXPECTED_TABLES = [
  "meta",
  "files",
  "symbols",
  "edges",
  "why_notes",
  "co_change",
];

describe("openGraphDb", () => {
  let cloneBase: string;

  beforeEach(async () => {
    cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "graph-sqlite-"));
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(cloneBase, { recursive: true, force: true });
  });

  it("creates all expected tables and sets WAL mode", async () => {
    const db = await openGraphDb(PROJECT_ID);

    const tables = db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
      )
      .all()
      .map((row) => row.name);
    for (const t of EXPECTED_TABLES) {
      expect(tables).toContain(t);
    }

    const journalMode = db.pragma("journal_mode", { simple: true });
    expect(journalMode).toBe("wal");

    expect(getGraphMeta(db, "schema_version")).toBe(String(GRAPH_SCHEMA_VERSION));

    db.close();
  });

  it("persists meta values via setGraphMeta", async () => {
    const db = await openGraphDb(PROJECT_ID);
    setGraphMeta(db, "indexed_sha", "abc123");
    expect(getGraphMeta(db, "indexed_sha")).toBe("abc123");
    setGraphMeta(db, "indexed_sha", "def456");
    expect(getGraphMeta(db, "indexed_sha")).toBe("def456");
    db.close();
  });

  it("read-only mode rejects writes", async () => {
    const first = await openGraphDb(PROJECT_ID);
    first.close();

    const ro = await openGraphDb(PROJECT_ID, { readOnly: true });
    expect(() => ro.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("x", "y")).toThrow();
    ro.close();
  });

  it("throws when fileMustExist=true and SQLite file is missing", async () => {
    await fs.mkdir(getGraphStoreDir("missing-project"), { recursive: true });
    await expect(
      openGraphDb("missing-project", { readOnly: true, fileMustExist: true })
    ).rejects.toThrow();
  });

  it("applyGraphSchema is idempotent on re-open", async () => {
    const first = await openGraphDb(PROJECT_ID);
    setGraphMeta(first, "schema_version", String(GRAPH_SCHEMA_VERSION));
    first.close();

    const second = await openGraphDb(PROJECT_ID);
    applyGraphSchema(second);
    expect(getGraphMeta(second, "schema_version")).toBe(String(GRAPH_SCHEMA_VERSION));
    second.close();
  });

  it("uses <CLONE_BASE_DIR>/graphs/<projectId>/graph.sqlite as the path", async () => {
    const dbPath = getGraphStoreDbPath(PROJECT_ID);
    expect(dbPath).toBe(path.join(cloneBase, "graphs", PROJECT_ID, "graph.sqlite"));
    const db = await openGraphDb(PROJECT_ID);
    db.close();
    const stat = await fs.stat(dbPath);
    expect(stat.isFile()).toBe(true);
  });

  it("rejects a project id that is not one path segment", async () => {
    await expect(openGraphDb("../p2")).rejects.toThrow("Invalid project id for graph store");
    await expect(fs.readdir(cloneBase)).resolves.toEqual([]);
  });
});

describe("isGraphStoreCurrent", () => {
  let cloneBase: string;

  async function seedStore(indexedSha: string | null): Promise<void> {
    const db = await openGraphDb(PROJECT_ID);
    if (indexedSha !== null) setGraphMeta(db, "indexed_sha", indexedSha);
    db.close();
  }

  beforeEach(async () => {
    cloneBase = await fs.mkdtemp(path.join(os.tmpdir(), "graph-current-"));
    vi.stubEnv("CLONE_BASE_DIR", cloneBase);
    logMock.warn.mockClear();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(cloneBase, { recursive: true, force: true });
  });

  it("is true when the store's indexed_sha equals lastIndexedSha", async () => {
    await seedStore("abc");
    await expect(isGraphStoreCurrent(PROJECT_ID, "abc")).resolves.toBe(true);
  });

  it("is false when the store is missing", async () => {
    await expect(isGraphStoreCurrent(PROJECT_ID, "abc")).resolves.toBe(false);
    expect(logMock.warn).not.toHaveBeenCalled();
    // Checking never creates the store.
    await expect(fs.readdir(cloneBase)).resolves.toEqual([]);
  });

  it("is false when the store has no indexed_sha", async () => {
    await seedStore(null);
    await expect(isGraphStoreCurrent(PROJECT_ID, "abc")).resolves.toBe(false);
  });

  it("is false when the store's indexed_sha is behind lastIndexedSha", async () => {
    await seedStore("older");
    await expect(isGraphStoreCurrent(PROJECT_ID, "abc")).resolves.toBe(false);
  });

  it("is false when the project has never been indexed", async () => {
    await seedStore("abc");
    await expect(isGraphStoreCurrent(PROJECT_ID, null)).resolves.toBe(false);
  });

  it("is false, with a warning, when the store path cannot be read", async () => {
    // A file where the store dir should be: stat fails with ENOTDIR, not ENOENT.
    await fs.mkdir(path.join(cloneBase, "graphs"), { recursive: true });
    await fs.writeFile(getGraphStoreDir(PROJECT_ID), "not a dir");
    await expect(isGraphStoreCurrent(PROJECT_ID, "abc")).resolves.toBe(false);
    expect(logMock.warn).toHaveBeenCalledWith(
      "[GraphStore] store unreadable, treating it as missing",
      expect.objectContaining({ projectId: PROJECT_ID })
    );
  });

  it("is false, with a warning, when graph.sqlite is not a database", async () => {
    await fs.mkdir(getGraphStoreDir(PROJECT_ID), { recursive: true });
    await fs.writeFile(getGraphStoreDbPath(PROJECT_ID), "garbage, not sqlite");
    await expect(isGraphStoreCurrent(PROJECT_ID, "abc")).resolves.toBe(false);
    expect(logMock.warn).toHaveBeenCalledWith(
      "[GraphStore] store unreadable, treating it as missing",
      expect.objectContaining({ projectId: PROJECT_ID })
    );
  });
});
