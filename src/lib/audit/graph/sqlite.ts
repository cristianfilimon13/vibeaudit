import { stat } from "node:fs/promises";

import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";

import { log } from "@/lib/logger";

import { ensureGraphStoreDir, getGraphStoreDbPath } from "./paths";

export const GRAPH_SCHEMA_VERSION = 1;

const DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS files (
    id       INTEGER PRIMARY KEY,
    path     TEXT UNIQUE NOT NULL,
    language TEXT,
    loc      INTEGER,
    is_test  INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_files_language ON files(language)`,
  `CREATE INDEX IF NOT EXISTS idx_files_is_test ON files(is_test)`,
  `CREATE TABLE IF NOT EXISTS symbols (
    id         INTEGER PRIMARY KEY,
    file_id    INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    kind       TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line   INTEGER NOT NULL,
    exported   INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name)`,
  `CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_id)`,
  `CREATE TABLE IF NOT EXISTS edges (
    id            INTEGER PRIMARY KEY,
    src_symbol_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
    dst_symbol_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src_symbol_id, kind)`,
  `CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst_symbol_id, kind)`,
  `CREATE TABLE IF NOT EXISTS why_notes (
    id      INTEGER PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    line    INTEGER NOT NULL,
    kind    TEXT NOT NULL,
    text    TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_why_notes_file ON why_notes(file_id)`,
  `CREATE INDEX IF NOT EXISTS idx_why_notes_kind ON why_notes(kind)`,
  `CREATE TABLE IF NOT EXISTS co_change (
    file_a_id   INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    file_b_id   INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    count       INTEGER NOT NULL,
    last_commit TEXT,
    PRIMARY KEY (file_a_id, file_b_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_co_change_count ON co_change(count DESC)`,
];

export interface OpenGraphDbOptions {
  readOnly?: boolean;
  fileMustExist?: boolean;
}

export async function openGraphDb(
  projectId: string,
  options: OpenGraphDbOptions = {}
): Promise<DatabaseType> {
  const { readOnly = false, fileMustExist = false } = options;

  if (!readOnly) {
    await ensureGraphStoreDir(projectId);
  }

  const dbPath = getGraphStoreDbPath(projectId);
  const db = new Database(dbPath, { readonly: readOnly, fileMustExist });
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  if (!readOnly) {
    applyGraphSchema(db);
  }

  return db;
}

/**
 * True when the project's store holds the graph of `lastIndexedSha`: the file
 * exists and its `indexed_sha` meta equals it. Anything else counts as a
 * missing store, and a missing store needs a full index. `openGraphDb` creates
 * the file and the schema before the indexer runs, and `indexed_sha` is written
 * only when an index succeeds, so a full index that failed leaves a store that
 * exists but is not current.
 */
export async function isGraphStoreCurrent(
  projectId: string,
  lastIndexedSha: string | null
): Promise<boolean> {
  if (lastIndexedSha === null) return false;

  const dbPath = getGraphStoreDbPath(projectId);
  try {
    await stat(dbPath);
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return false;
    log.warn("[GraphStore] store unreadable, treating it as missing", {
      projectId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }

  try {
    const db = await openGraphDb(projectId, { readOnly: true, fileMustExist: true });
    try {
      return getGraphMeta(db, "indexed_sha") === lastIndexedSha;
    } finally {
      db.close();
    }
  } catch (err) {
    log.warn("[GraphStore] store unreadable, treating it as missing", {
      projectId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export function applyGraphSchema(db: DatabaseType): void {
  const tx = db.transaction(() => {
    for (const stmt of DDL_STATEMENTS) {
      db.exec(stmt);
    }
    const currentVersion = getGraphMeta(db, "schema_version");
    if (currentVersion === null) {
      setGraphMeta(db, "schema_version", String(GRAPH_SCHEMA_VERSION));
    }
  });
  tx();
}

export function getGraphMeta(db: DatabaseType, key: string): string | null {
  const row = db
    .prepare<[string], { value: string }>("SELECT value FROM meta WHERE key = ?")
    .get(key);
  return row?.value ?? null;
}

export function setGraphMeta(db: DatabaseType, key: string, value: string): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, value);
}
