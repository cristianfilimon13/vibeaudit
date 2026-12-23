import type { Prisma } from "@/generated/prisma";
import { readGitInGroup } from "@/lib/github/git-process";
import { CRG_DEFAULT_TIMEOUT_MS } from "@/lib/watchdog-constants";
import { log } from "@/lib/logger";
import { validateEnv } from "@/lib/env";
import { readRepoRootHeadSha } from "@/lib/repo/git-head";

import { indexCoChange } from "./co-change";
import { removeGraphStoreDir } from "./paths";
import { openGraphDb, setGraphMeta, getGraphMeta } from "./sqlite";
import { runCodeReviewGraph } from "./python-wrapper";
import { indexWhyNotes } from "./why-notes";

export interface IndexResult {
  indexedSha: string;
  prevSha: string | null;
  durationMs: number;
  nodeCount: number;
  edgeCount: number;
  whyNoteCount: number;
  coChangePairsCount: number;
  filesIndexedCount: number;
  filesSkippedCount: number;
  summary: Prisma.InputJsonObject;
  skipped: boolean;
}

export interface IndexRepoOptions {
  incremental?: boolean;
  prevSha?: string | null;
  binary?: string;
  timeoutMs?: number;
  /** Stops the indexer and the surrounding git and filesystem work. */
  signal?: AbortSignal;
}

export const INDEXER_IMPL = "python-v1";

export async function indexRepo(
  projectId: string,
  repoPath: string,
  options: IndexRepoOptions = {}
): Promise<IndexResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  const started = Date.now();
  const env = validateEnv();

  // Repo-root HEAD only: a non-git working copy inside the app's own checkout
  // must not index under the app's HEAD.
  const currentSha = await readRepoRootHeadSha(repoPath, signal);
  signal?.throwIfAborted();
  if (!currentSha) {
    throw new Error(`git HEAD unavailable: ${repoPath} is not a git repository root with a commit`);
  }

  if (options.incremental && options.prevSha && options.prevSha === currentSha) {
    log.info("[GraphIndexer] skip — SHA unchanged", { projectId, repoPath, sha: currentSha });
    return {
      indexedSha: currentSha,
      prevSha: options.prevSha,
      durationMs: Date.now() - started,
      nodeCount: 0,
      edgeCount: 0,
      whyNoteCount: 0,
      coChangePairsCount: 0,
      filesIndexedCount: 0,
      filesSkippedCount: 0,
      summary: { reason: "sha-unchanged" },
      skipped: true,
    };
  }

  log.info("[GraphIndexer] start", {
    projectId,
    repoPath,
    sha: currentSha,
    prevSha: options.prevSha ?? null,
    incremental: Boolean(options.incremental),
  });

  // A full index starts from an empty store. A store that cannot be read (a
  // file that is not SQLite, say) would make every full index fail, and
  // nothing else removes it while the project is in use.
  if (!options.incremental) {
    await removeGraphStoreDir(projectId);
    signal?.throwIfAborted();
  }

  let changedFiles: string[] | undefined;
  if (options.incremental && options.prevSha) {
    // Unlike a SIGINT-only abort, the group deadline also stops a stuck helper.
    const deadline = AbortSignal.timeout(CRG_DEFAULT_TIMEOUT_MS);
    try {
      const diff = await readGitInGroup(
        ["diff", "--name-only", "--end-of-options", options.prevSha, currentSha, "--"],
        { cwd: repoPath, signal: signal ? AbortSignal.any([signal, deadline]) : deadline }
      );
      signal?.throwIfAborted();
      changedFiles = diff
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
    } catch (err) {
      signal?.throwIfAborted();
      log.warn("[GraphIndexer] diff failed, falling back to full index", {
        projectId,
        repoPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // The store lives outside the repository, keyed by the project id.
  const db = await openGraphDb(projectId);
  try {
    signal?.throwIfAborted();
    const prevShaSnapshot = options.prevSha ?? getGraphMeta(db, "indexed_sha");

    // This connection belongs to this index attempt. The per-phase SQLite
    // transactions nest as savepoints. Readers keep seeing the previous
    // complete graph until COMMIT, and closing on any failure rolls back
    // the imported symbols, notes and pairs along with the SHA.
    db.exec("BEGIN");
    const wrapperResult = await runCodeReviewGraph(repoPath, db, {
      projectId,
      binary: options.binary,
      timeoutMs: options.timeoutMs,
      changedFiles,
      signal,
    });

    signal?.throwIfAborted();
    const why = await indexWhyNotes(repoPath, db, { signal });
    signal?.throwIfAborted();
    const coChange = await indexCoChange(repoPath, db, {
      windowDays: env.AUDIT_GRAPH_COCHANGE_WINDOW_DAYS,
      maxPairs: env.AUDIT_GRAPH_COCHANGE_MAX_PAIRS,
      signal,
    });

    signal?.throwIfAborted();
    const nowIso = new Date().toISOString();
    setGraphMeta(db, "indexed_sha", currentSha);
    setGraphMeta(db, "indexed_at_iso", nowIso);
    setGraphMeta(db, "indexer_impl", INDEXER_IMPL);

    const nodeCount = (db.prepare("SELECT COUNT(*) as c FROM symbols").get() as { c: number }).c;
    const edgeCount = (db.prepare("SELECT COUNT(*) as c FROM edges").get() as { c: number }).c;

    const result: IndexResult = {
      indexedSha: currentSha,
      prevSha: prevShaSnapshot ?? null,
      durationMs: Date.now() - started,
      nodeCount,
      edgeCount,
      whyNoteCount: why.count,
      coChangePairsCount: coChange.pairsInserted,
      filesIndexedCount: wrapperResult.filesIndexed,
      filesSkippedCount: wrapperResult.filesSkipped,
      summary: {
        perLanguage: wrapperResult.perLanguage,
        whyFilesScanned: why.filesScanned,
        coChangeCommitsScanned: coChange.commitsScanned,
      },
      skipped: false,
    };

    signal?.throwIfAborted();
    db.exec("COMMIT");
    log.info("[GraphIndexer] done", {
      projectId,
      repoPath,
      sha: currentSha,
      durationMs: result.durationMs,
      nodeCount,
      edgeCount,
    });

    return result;
  } finally {
    db.close();
  }
}
