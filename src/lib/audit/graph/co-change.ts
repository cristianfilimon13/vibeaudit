import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { readGitInGroup } from "@/lib/github/git-process";
import type { Database as DatabaseType } from "better-sqlite3";

import { log } from "@/lib/logger";

const DEFAULT_TIMEOUT_MS = 60_000;

export interface CoChangeOptions {
  windowDays: number;
  maxPairs: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CoChangeResult {
  pairsInserted: number;
  commitsScanned: number;
}

interface PairAggregate {
  count: number;
  lastCommit: string;
}

export async function indexCoChange(
  repoPath: string,
  db: DatabaseType,
  options: CoChangeOptions
): Promise<CoChangeResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { signal } = options;
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(timeoutMs);

  const sinceArg = `--since=${options.windowDays}.days`;

  let raw: string;
  try {
    raw = await readGitInGroup([
      "log",
      "--name-only",
      "--no-merges",
      "--pretty=format:%x00COMMIT %H",
      sinceArg,
    ], { cwd: repoPath, signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
  } catch (err) {
    signal?.throwIfAborted();
    log.warn("[CoChange] git log failed", {
      repoPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return { pairsInserted: 0, commitsScanned: 0 };
  }

  signal?.throwIfAborted();
  const commits = parseGitLog(raw);
  const pairs = await aggregatePairs(commits, options.maxPairs, signal);
  signal?.throwIfAborted();

  const ensureFile = db.prepare(
    "INSERT OR IGNORE INTO files (path, language, loc, is_test) VALUES (?, NULL, NULL, 0)"
  );
  const getFileId = db.prepare<[string], { id: number }>(
    "SELECT id FROM files WHERE path = ?"
  );
  const insertPair = db.prepare(
    "INSERT OR REPLACE INTO co_change (file_a_id, file_b_id, count, last_commit) VALUES (?, ?, ?, ?)"
  );

  let inserted = 0;
  const tx = db.transaction(() => {
    db.exec("DELETE FROM co_change");
    for (const [pairKey, agg] of pairs) {
      const [a, b] = pairKey.split("\u0000");
      if (!a || !b) continue;
      ensureFile.run(a);
      ensureFile.run(b);
      const idA = getFileId.get(a)?.id;
      const idB = getFileId.get(b)?.id;
      if (idA === undefined || idB === undefined) continue;
      const [first, second] = idA < idB ? [idA, idB] : [idB, idA];
      insertPair.run(first, second, agg.count, agg.lastCommit);
      inserted += 1;
    }
  });
  tx();

  log.info("[CoChange] indexed", {
    repoPath,
    commitsScanned: commits.length,
    pairsInserted: inserted,
    windowDays: options.windowDays,
  });

  return { pairsInserted: inserted, commitsScanned: commits.length };
}

interface CommitFiles {
  sha: string;
  files: string[];
}

function parseGitLog(raw: string): CommitFiles[] {
  const commits: CommitFiles[] = [];
  if (!raw) return commits;

  const chunks = raw.split("\u0000COMMIT ").filter(Boolean);
  for (const chunk of chunks) {
    const lines = chunk.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    const sha = lines[0] ?? "";
    const files = lines.slice(1).filter((line) => !line.startsWith("\u0000"));
    if (files.length > 0) {
      commits.push({ sha, files });
    }
  }

  return commits;
}

async function aggregatePairs(
  commits: CommitFiles[],
  maxPairs: number,
  signal?: AbortSignal
): Promise<Map<string, PairAggregate>> {
  const pairs = new Map<string, PairAggregate>();
  let visited = 0;

  for (const commit of commits) {
    const uniqueFiles = Array.from(new Set(commit.files)).sort();
    for (let i = 0; i < uniqueFiles.length; i++) {
      for (let j = i + 1; j < uniqueFiles.length; j++) {
        // A single commit can generate millions of pairs. Give the run
        // watcher a chance to interrupt it before the SQLite transaction.
        if (signal && ++visited % 8192 === 0) {
          await yieldToEventLoop();
          signal.throwIfAborted();
        }
        const a = uniqueFiles[i] ?? "";
        const b = uniqueFiles[j] ?? "";
        if (!a || !b) continue;
        const key = `${a}\u0000${b}`;
        const existing = pairs.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          pairs.set(key, { count: 1, lastCommit: commit.sha });
        }
      }
    }
  }

  if (pairs.size <= maxPairs) return pairs;

  const sorted = Array.from(pairs.entries())
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, maxPairs);
  return new Map(sorted);
}
