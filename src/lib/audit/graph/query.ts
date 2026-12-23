import { statSync } from "node:fs";

import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";

export type QueryGraphAction =
  | "callers_of"
  | "callees_of"
  | "untested_hotspots"
  | "bridges"
  | "co_change_partners"
  | "find_by_name";

export interface QueryGraphArgs {
  symbol?: string;
  file?: string;
  name_pattern?: string;
  kind?: "function" | "class" | "method" | "any";
  limit?: number;
}

export interface QueryGraphInput {
  action: QueryGraphAction;
  args: QueryGraphArgs;
}

export interface QueryGraphOutput<TRow = Record<string, unknown>> {
  rows: TRow[];
  truncated: boolean;
}

export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;
const POOL_MAX = 10;

export class GraphDbNotFoundError extends Error {
  constructor(message = "Graph SQLite not found for this repo") {
    super(message);
    this.name = "GraphDbNotFoundError";
  }
}

interface PoolEntry {
  db: DatabaseType;
  /** `dev:ino` of the file the handle opened. */
  identity: string;
  lastUsedAt: number;
}

const pool = new Map<string, PoolEntry>();

/** `dev:ino` of the store file; null when it does not exist. Any other stat failure throws. */
function fileIdentity(dbPath: string): string | null {
  const stat = statSync(dbPath, { throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}` : null;
}

function closePooled(dbPath: string): void {
  const entry = pool.get(dbPath);
  if (!entry) return;
  entry.db.close();
  pool.delete(dbPath);
}

function openReadOnly(dbPath: string): DatabaseType {
  // A full index removes the store and builds a new file at the same path. A
  // pooled handle still reads the old, unlinked file, so a handle opened on
  // another file (or on a file that is gone or unreadable) is closed and
  // opened again. An unreadable store reads as a missing one, like a failed open.
  let identity: string | null;
  try {
    identity = fileIdentity(dbPath);
  } catch (err) {
    closePooled(dbPath);
    throw new GraphDbNotFoundError(
      `Graph SQLite unreadable at ${dbPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const existing = pool.get(dbPath);
  if (existing && existing.identity === identity) {
    existing.lastUsedAt = Date.now();
    return existing.db;
  }
  closePooled(dbPath);
  if (identity === null) throw new GraphDbNotFoundError(`Graph SQLite not found at ${dbPath}`);
  let db: DatabaseType;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    throw new GraphDbNotFoundError(
      `Graph SQLite not found at ${dbPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  pool.set(dbPath, { db, identity, lastUsedAt: Date.now() });
  if (pool.size > POOL_MAX) {
    const oldest = Array.from(pool.entries()).sort(
      (a, b) => a[1].lastUsedAt - b[1].lastUsedAt
    )[0];
    if (oldest) {
      try {
        oldest[1].db.close();
      } catch {
        // ignore
      }
      pool.delete(oldest[0]);
    }
  }
  return db;
}

export function closeAllGraphConnections(): void {
  for (const [, entry] of pool) {
    try {
      entry.db.close();
    } catch {
      // ignore
    }
  }
  pool.clear();
}

function clampLimit(input: number | undefined): number {
  if (!input || input <= 0) return DEFAULT_LIMIT;
  return Math.min(input, MAX_LIMIT);
}

function resolveSymbol(symbol: string): { file?: string; name: string } {
  const idx = symbol.indexOf(":");
  if (idx === -1) return { name: symbol };
  return { file: symbol.slice(0, idx), name: symbol.slice(idx + 1) };
}

/** Read-only graph query on the store at `dbPath`. */
export async function queryGraphStore(
  dbPath: string,
  input: QueryGraphInput
): Promise<QueryGraphOutput> {
  const db = openReadOnly(dbPath);
  const limit = clampLimit(input.args.limit);
  const fetchLimit = limit + 1;

  switch (input.action) {
    case "callers_of":
      return callersOf(db, input.args, limit, fetchLimit);
    case "callees_of":
      return calleesOf(db, input.args, limit, fetchLimit);
    case "untested_hotspots":
      return untestedHotspots(db, limit, fetchLimit);
    case "bridges":
      return bridges(db, limit, fetchLimit);
    case "co_change_partners":
      return coChangePartners(db, input.args, limit, fetchLimit);
    case "find_by_name":
      return findByName(db, input.args, limit, fetchLimit);
    default: {
      const exhaustive: never = input.action;
      throw new Error(`Unknown queryGraph action: ${String(exhaustive)}`);
    }
  }
}

function callersOf(
  db: DatabaseType,
  args: QueryGraphArgs,
  limit: number,
  fetchLimit: number
): QueryGraphOutput {
  if (!args.symbol) throw new Error("callers_of requires args.symbol");
  const { file, name } = resolveSymbol(args.symbol);

  const filterFile = file ? "AND f_dst.path = ?" : "";
  const params: unknown[] = file ? [name, file, fetchLimit] : [name, fetchLimit];

  const rows = db
    .prepare(
      `SELECT f_src.path AS file, s_src.name AS symbol, e.kind AS edge_kind,
              s_dst.name AS target
       FROM edges e
       JOIN symbols s_dst ON s_dst.id = e.dst_symbol_id
       JOIN files f_dst ON f_dst.id = s_dst.file_id
       JOIN symbols s_src ON s_src.id = e.src_symbol_id
       JOIN files f_src ON f_src.id = s_src.file_id
       WHERE e.kind = 'call' AND s_dst.name = ? ${filterFile}
       LIMIT ?`
    )
    .all(...params) as Record<string, unknown>[];

  return truncate(rows, limit, fetchLimit);
}

function calleesOf(
  db: DatabaseType,
  args: QueryGraphArgs,
  limit: number,
  fetchLimit: number
): QueryGraphOutput {
  if (!args.symbol) throw new Error("callees_of requires args.symbol");
  const { file, name } = resolveSymbol(args.symbol);

  const filterFile = file ? "AND f_src.path = ?" : "";
  const params: unknown[] = file ? [name, file, fetchLimit] : [name, fetchLimit];

  const rows = db
    .prepare(
      `SELECT f_src.path AS source_file, s_src.name AS source_symbol,
              s_dst.name AS callee, f_dst.path AS callee_file
       FROM edges e
       JOIN symbols s_src ON s_src.id = e.src_symbol_id
       JOIN files f_src ON f_src.id = s_src.file_id
       JOIN symbols s_dst ON s_dst.id = e.dst_symbol_id
       JOIN files f_dst ON f_dst.id = s_dst.file_id
       WHERE e.kind = 'call' AND s_src.name = ? ${filterFile}
       LIMIT ?`
    )
    .all(...params) as Record<string, unknown>[];

  return truncate(rows, limit, fetchLimit);
}

function untestedHotspots(
  db: DatabaseType,
  limit: number,
  fetchLimit: number
): QueryGraphOutput {
  const rows = db
    .prepare(
      `SELECT f.path AS file, COUNT(e.id) AS incoming_edges
       FROM files f
       JOIN symbols s ON s.file_id = f.id
       JOIN edges e ON e.dst_symbol_id = s.id AND e.kind = 'call'
       WHERE f.is_test = 0
         AND NOT EXISTS (
           SELECT 1 FROM edges te
           WHERE te.kind = 'test_covers' AND te.dst_symbol_id = s.id
         )
       GROUP BY f.id
       ORDER BY incoming_edges DESC
       LIMIT ?`
    )
    .all(fetchLimit) as Record<string, unknown>[];

  return truncate(rows, limit, fetchLimit);
}

function bridges(
  db: DatabaseType,
  limit: number,
  fetchLimit: number
): QueryGraphOutput {
  const rows = db
    .prepare(
      `SELECT s.name AS symbol, f.path AS file,
              (
                (SELECT COUNT(*) FROM edges WHERE src_symbol_id = s.id) +
                (SELECT COUNT(*) FROM edges WHERE dst_symbol_id = s.id)
              ) AS degree
       FROM symbols s
       JOIN files f ON f.id = s.file_id
       ORDER BY degree DESC
       LIMIT ?`
    )
    .all(fetchLimit) as Record<string, unknown>[];

  return truncate(rows, limit, fetchLimit);
}

function coChangePartners(
  db: DatabaseType,
  args: QueryGraphArgs,
  limit: number,
  fetchLimit: number
): QueryGraphOutput {
  if (!args.file) throw new Error("co_change_partners requires args.file");

  const rows = db
    .prepare(
      `SELECT
         CASE WHEN cc.file_a_id = target.id THEN f_b.path ELSE f_a.path END AS partner,
         cc.count AS count,
         cc.last_commit AS last_commit
       FROM co_change cc
       JOIN files target ON target.path = ?
       JOIN files f_a ON f_a.id = cc.file_a_id
       JOIN files f_b ON f_b.id = cc.file_b_id
       WHERE cc.file_a_id = target.id OR cc.file_b_id = target.id
       ORDER BY cc.count DESC
       LIMIT ?`
    )
    .all(args.file, fetchLimit) as Record<string, unknown>[];

  return truncate(rows, limit, fetchLimit);
}

function findByName(
  db: DatabaseType,
  args: QueryGraphArgs,
  limit: number,
  fetchLimit: number
): QueryGraphOutput {
  if (!args.name_pattern) throw new Error("find_by_name requires args.name_pattern");

  const kindClause = args.kind && args.kind !== "any" ? "AND s.kind = ?" : "";
  const params: unknown[] = args.kind && args.kind !== "any"
    ? [`%${args.name_pattern}%`, args.kind, fetchLimit]
    : [`%${args.name_pattern}%`, fetchLimit];

  const rows = db
    .prepare(
      `SELECT s.name AS symbol, s.kind AS kind, f.path AS file,
              s.start_line AS line
       FROM symbols s
       JOIN files f ON f.id = s.file_id
       WHERE s.name LIKE ? COLLATE NOCASE ${kindClause}
       ORDER BY f.path, s.start_line
       LIMIT ?`
    )
    .all(...params) as Record<string, unknown>[];

  return truncate(rows, limit, fetchLimit);
}

function truncate<T>(rows: T[], limit: number, fetchLimit: number): QueryGraphOutput<T> {
  if (rows.length >= fetchLimit) {
    return { rows: rows.slice(0, limit), truncated: true };
  }
  return { rows, truncated: false };
}
