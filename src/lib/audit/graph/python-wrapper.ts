import { promises as fs } from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";

import { AuditCanceledError, CLI_KILL_GRACE_MS } from "@/lib/audit/cancellation";
import { buildCliEnv, spawnCliProcess, type CliProcessOutput } from "@/lib/audit/cli-process";
import { CRG_DEFAULT_TIMEOUT_MS } from "@/lib/watchdog-constants";
import { log } from "@/lib/logger";

import { ensureGraphStoreDir, getGraphStoreCrgDir } from "./paths";
import {
  CodeReviewGraphMissingError,
  CodeReviewGraphRunError,
  type CrgImportResult,
} from "./wrapper-contract";

const DEFAULT_BINARY = "code-review-graph";
const CANCELED_MESSAGE = "code-review-graph canceled";

/**
 * Bound the wait for pipes held outside the group. This timer never replaces
 * the wait for the group itself to stop.
 */
const OUTPUT_CLOSE_WAIT_MS = CLI_KILL_GRACE_MS + 1_000;

export interface RunCodeReviewGraphOptions {
  /** Picks the graph store that holds `CRG_DATA_DIR`. */
  projectId: string;
  binary?: string;
  timeoutMs?: number;
  changedFiles?: string[];
  /** Extra indexer variables. The project always owns the data and repository paths. */
  env?: NodeJS.ProcessEnv;
  /** Stops the indexer and every process it forked; the call then rejects as canceled. */
  signal?: AbortSignal;
}

export function getCrgDataDir(projectId: string): string {
  return getGraphStoreCrgDir(projectId);
}

export function getCrgDbPath(projectId: string): string {
  return path.join(getCrgDataDir(projectId), "graph.db");
}

export async function runCodeReviewGraph(
  repoPath: string,
  targetDb: DatabaseType,
  options: RunCodeReviewGraphOptions
): Promise<CrgImportResult> {
  const binary = options.binary ?? DEFAULT_BINARY;
  const timeoutMs = options.timeoutMs ?? CRG_DEFAULT_TIMEOUT_MS;

  await ensureGraphStoreDir(options.projectId);
  const crgDataDir = getCrgDataDir(options.projectId);
  await fs.mkdir(crgDataDir, { recursive: true });

  const subcommand = options.changedFiles && options.changedFiles.length > 0 ? "update" : "build";

  log.info("[GraphWrapper] invoking code-review-graph", {
    projectId: options.projectId,
    repoPath,
    subcommand,
    timeoutMs,
  });

  const childEnv: NodeJS.ProcessEnv = {
    ...buildCliEnv("graph"),
    ...options.env,
    CRG_DATA_DIR: crgDataDir,
    CRG_REPO_ROOT: repoPath,
  };

  await spawnCrg(binary, [subcommand], {
    cwd: repoPath,
    env: childEnv,
    timeoutMs,
    signal: options.signal,
  });

  const crgDbPath = getCrgDbPath(options.projectId);
  const exists = await fileExists(crgDbPath);
  // The cancel can also come after the indexer exited.
  if (options.signal?.aborted) throw new AuditCanceledError(CANCELED_MESSAGE);
  if (!exists) {
    throw new CodeReviewGraphRunError(
      `code-review-graph completed but produced no graph at ${crgDbPath}`,
      0,
      ""
    );
  }

  return importCrgIntoTarget(crgDbPath, targetDb);
}

/**
 * A stopped call settles only after the group stops. Any of its processes
 * can still write the graph store, even after the leader exits.
 */
async function spawnCrg(
  binary: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }
): Promise<void> {
  const { cwd, env, timeoutMs, signal } = options;
  if (signal?.aborted) throw new AuditCanceledError(CANCELED_MESSAGE);

  // The indexer reads no input: an empty one closes its stdin.
  const handle = spawnCliProcess(binary, args, { cwd, env, stdin: "" });

  let closeTimer: NodeJS.Timeout | undefined;
  let giveUpOnOutput: () => void = () => {};
  const outputHeldOpen = new Promise<null>((resolve) => {
    giveUpOnOutput = () => resolve(null);
  });

  const stop = (reason: "timeout" | "cancel") => {
    if (handle.stop) return;
    handle.terminate(reason);
    closeTimer = setTimeout(giveUpOnOutput, OUTPUT_CLOSE_WAIT_MS).unref();
  };
  const onAbort = () => stop("cancel");
  const timer = setTimeout(() => stop("timeout"), timeoutMs);
  signal?.addEventListener("abort", onAbort, { once: true });

  let output: CliProcessOutput | null;
  try {
    output = await Promise.race([handle.output.finally(() => handle.finished), outputHeldOpen]);
  } catch (error) {
    // Shutting down can itself break stdin or overflow stdout.
    if (handle.stop?.reason !== "timeout" && handle.stop?.reason !== "cancel") {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new CodeReviewGraphMissingError();
      }
      throw error;
    }
    output = null;
  } finally {
    clearTimeout(timer);
    clearTimeout(closeTimer);
    signal?.removeEventListener("abort", onAbort);
    await handle.finished;
  }

  if (handle.stop?.reason === "cancel") throw new AuditCanceledError(CANCELED_MESSAGE);
  if (handle.stop?.reason === "timeout" || output === null) {
    throw new CodeReviewGraphRunError(
      `code-review-graph timed out after ${timeoutMs}ms`,
      null,
      output?.stderrTail ?? handle.stderrTail
    );
  }
  if (output.code !== 0) {
    throw new CodeReviewGraphRunError(
      `code-review-graph exited with code ${output.code}`,
      output.code,
      output.stderrTail
    );
  }
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

// CRG records per-file parse failures in an `errors` table when running with
// degraded parsing. Older or different CLI versions may omit the table; we
// degrade silently to 0 in that case.
function countCrgErrors(crgDb: DatabaseType): number {
  try {
    const tableExists = crgDb
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='errors'"
      )
      .get();
    if (!tableExists) return 0;
    const row = crgDb
      .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM errors")
      .get();
    return row?.c ?? 0;
  } catch {
    return 0;
  }
}

const FILE_KINDS = new Set(["File"]);
const SYMBOL_KINDS = new Set(["Class", "Function", "Type", "Method", "Test"]);
const EDGE_KIND_MAP: Record<string, "call" | "import" | "test_covers"> = {
  CALLS: "call",
  IMPORTS_FROM: "import",
  TESTED_BY: "test_covers",
};

interface CrgNodeRow {
  kind: string;
  name: string;
  qualified_name: string;
  file_path: string;
  line_start: number | null;
  line_end: number | null;
  language: string | null;
  is_test: number;
}

interface CrgEdgeRow {
  kind: string;
  source_qualified: string;
  target_qualified: string;
  file_path: string;
  line: number | null;
}

export function importCrgIntoTarget(
  crgDbPath: string,
  targetDb: DatabaseType
): CrgImportResult {
  // CRG produces a complete snapshot of `nodes` and `edges` on every run, so we
  // mirror that by replacing files/symbols/edges in target SQLite atomically.
  // co_change is owned by indexCoChange and untouched here. why_notes is owned
  // by indexWhyNotes.
  const crgDb = new Database(crgDbPath, { readonly: true, fileMustExist: true });

  try {
    const result: CrgImportResult = {
      filesIndexed: 0,
      filesSkipped: countCrgErrors(crgDb),
      symbolsInserted: 0,
      edgesInserted: 0,
      perLanguage: {},
    };

    const nodes = crgDb
      .prepare<[], CrgNodeRow>(
        `SELECT kind, name, qualified_name, file_path, line_start, line_end, language, is_test
         FROM nodes`
      )
      .all();

    const edges = crgDb
      .prepare<[], CrgEdgeRow>(
        `SELECT kind, source_qualified, target_qualified, file_path, line FROM edges`
      )
      .all();

    const tx = targetDb.transaction(() => {
      targetDb.exec(
        "DELETE FROM edges; DELETE FROM symbols; DELETE FROM files;"
      );

      const insertFile = targetDb.prepare(
        `INSERT INTO files (path, language, loc, is_test) VALUES (?, ?, ?, ?)`
      );
      const insertSymbol = targetDb.prepare(
        `INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported) VALUES (?, ?, ?, ?, ?, ?)`
      );
      const insertEdge = targetDb.prepare(
        `INSERT INTO edges (src_symbol_id, dst_symbol_id, kind) VALUES (?, ?, ?)`
      );

      const fileIdByPath = new Map<string, number>();
      const symbolIdByQualified = new Map<string, number>();
      const fileLanguage = new Map<string, string | null>();

      for (const n of nodes) {
        if (FILE_KINDS.has(n.kind)) {
          if (!fileIdByPath.has(n.file_path)) {
            const info = insertFile.run(
              n.file_path,
              n.language,
              null,
              n.is_test ? 1 : 0
            );
            fileIdByPath.set(n.file_path, Number(info.lastInsertRowid));
            fileLanguage.set(n.file_path, n.language);
            result.filesIndexed += 1;
            const langKey = n.language ?? "unknown";
            result.perLanguage[langKey] ??= { files: 0, symbols: 0 };
            result.perLanguage[langKey].files += 1;
          }
        }
      }

      for (const n of nodes) {
        if (!SYMBOL_KINDS.has(n.kind)) continue;

        let fileId = fileIdByPath.get(n.file_path);
        if (fileId === undefined) {
          const info = insertFile.run(
            n.file_path,
            n.language,
            null,
            n.is_test ? 1 : 0
          );
          fileId = Number(info.lastInsertRowid);
          fileIdByPath.set(n.file_path, fileId);
          fileLanguage.set(n.file_path, n.language);
          result.filesIndexed += 1;
        }

        const start = n.line_start ?? 0;
        const end = n.line_end ?? start;
        const info = insertSymbol.run(fileId, n.name, n.kind.toLowerCase(), start, end, 0);
        symbolIdByQualified.set(n.qualified_name, Number(info.lastInsertRowid));
        result.symbolsInserted += 1;
        const langKey = fileLanguage.get(n.file_path) ?? "unknown";
        result.perLanguage[langKey] ??= { files: 0, symbols: 0 };
        result.perLanguage[langKey].symbols += 1;
      }

      for (const e of edges) {
        const mapped = EDGE_KIND_MAP[e.kind];
        if (!mapped) continue;
        const src = symbolIdByQualified.get(e.source_qualified);
        const dst = symbolIdByQualified.get(e.target_qualified);
        if (src === undefined || dst === undefined) continue;
        insertEdge.run(src, dst, mapped);
        result.edgesInserted += 1;
      }
    });

    tx();

    log.info("[GraphWrapper] CRG import complete", {
      files: result.filesIndexed,
      symbols: result.symbolsInserted,
      edges: result.edgesInserted,
    });

    return result;
  } finally {
    crgDb.close();
  }
}
