import { withProjectOwner, projectOwner } from "@/lib/queue/project-work";
import { log } from "@/lib/logger";
import { resolveLocalPath } from "@/lib/github/repo-manager";
import { readRepoRootHeadSha } from "@/lib/repo/git-head";
import { publicFailureNote, publicFailureText, type PublicFailureText } from "../failure-text";

import { indexRepo } from "./indexer";
import { isGraphStoreCurrent } from "./sqlite";

export type EnsureGraphFreshStatus =
  | "fresh"
  | "indexed"
  | "skipped"
  | "no-graph"
  | "failed";

export interface EnsureGraphFreshResult {
  status: EnsureGraphFreshStatus;
  graphRunId?: string;
  errorMessage?: PublicFailureText;
}

export async function ensureGraphFresh(
  projectId: string,
  auditRunId: string,
  signal?: AbortSignal
): Promise<EnsureGraphFreshResult> {
  return withProjectOwner<EnsureGraphFreshResult>(
    projectId,
    () => ({ status: "failed", errorMessage: publicFailureNote("graph indexing in progress") }),
    (owner) => refresh(projectId, auditRunId, signal ? AbortSignal.any([signal, owner.signal]) : owner.signal)
  );
}

async function refresh(projectId: string, auditRunId: string, signal: AbortSignal): Promise<EnsureGraphFreshResult> {
  const { db: prisma, signal: lockSignal } = projectOwner(projectId);
  signal.throwIfAborted();
  const project = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: {
      id: true,
      repoType: true,
      repoPath: true,
      repoStatus: true,
      lastIndexedSha: true,
      graphSkipped: true,
    },
  });

  if (!project) {
    return { status: "no-graph", errorMessage: publicFailureNote("project not found") };
  }
  if (project.graphSkipped) {
    return { status: "skipped" };
  }

  const repoPath = resolveLocalPath({
    id: project.id,
    repoType: project.repoType,
    repoPath: project.repoPath,
  });

  // A store that is missing, empty or behind `lastIndexedSha` needs a full
  // index: an incremental one from `lastIndexedSha` would skip on an unchanged
  // SHA, or index only the diff, and leave the graph empty or partial.
  const current = await isGraphStoreCurrent(projectId, project.lastIndexedSha);

  // Repo-root HEAD only: a non-git working copy inside the app's own checkout
  // must not take the app's HEAD as its own.
  const currentSha = await readRepoRootHeadSha(repoPath, signal);
  if (!currentSha) {
    log.warn("[GraphFresh] git HEAD unavailable", { projectId, repoPath });
    return { status: "no-graph", errorMessage: publicFailureNote("git HEAD unavailable") };
  }

  if (current && project.lastIndexedSha === currentSha) {
    return { status: "fresh" };
  }

  signal.throwIfAborted();
  // Recovery after a lost session uses the inline run as proof of ownership.
  // Publish it with the badge, so neither can be stranded without the other.
  const runRow = await prisma.$transaction(async (tx) => {
    const acquired = await tx.project.updateMany({
      where: { id: projectId, repoStatus: { in: ["READY", "FAILED"] } },
      data: { repoStatus: "INDEXING" },
    });
    if (!acquired.count) return null;
    return tx.graphIndexRun.create({
      data: {
        projectId,
        auditRunId,
        status: "INDEXING",
        triggeredBy: "ensure-fresh",
        prevIndexedSha: project.lastIndexedSha,
        startedAt: new Date(),
      },
      select: { id: true },
    });
  });
  if (!runRow) {
    // There cannot be a concurrent index writer while we hold the project.
    // Re-read once for an already published result, never poll under the lock.
    signal.throwIfAborted();
    const latest = await prisma.project.findUnique({
      where: { id: projectId, deletedAt: null },
      select: { repoStatus: true, lastIndexedSha: true, graphIndexError: true },
    });
    if (latest?.repoStatus === "READY" && latest.lastIndexedSha === currentSha) {
      return { status: "fresh" };
    }
    if (latest?.repoStatus === "READY_NO_GRAPH") {
      return { status: "skipped" };
    }
    if (latest?.repoStatus === "FAILED") {
      return {
        status: "failed",
        // A previous release could have stored a traceback on this project.
        errorMessage: publicFailureText(latest.graphIndexError ?? "concurrent indexing failed", {
          phase: "graph_index",
          runId: auditRunId,
          projectId,
        }),
      };
    }
    return { status: "failed", errorMessage: publicFailureNote("graph indexing in progress") };
  }

  try {
    if (!current && project.lastIndexedSha) {
      log.info("[GraphFresh] graph store missing or behind — full index", {
        projectId,
        lastIndexedSha: project.lastIndexedSha,
      });
    }
    const result = await indexRepo(projectId, repoPath, {
      signal,
      incremental: current,
      prevSha: current ? project.lastIndexedSha : null,
    });

    signal.throwIfAborted();
    await prisma.$transaction([
      prisma.graphIndexRun.update({
        where: { id: runRow.id },
        data: {
          status: "COMPLETED",
          indexedSha: result.indexedSha,
          durationMs: result.durationMs,
          nodeCount: result.nodeCount,
          edgeCount: result.edgeCount,
          whyNoteCount: result.whyNoteCount,
          coChangePairsCount: result.coChangePairsCount,
          filesIndexedCount: result.filesIndexedCount,
          filesSkippedCount: result.filesSkippedCount,
          summary: result.summary,
          completedAt: new Date(),
        },
      }),
      prisma.project.update({
        where: { id: projectId },
        data: {
          repoStatus: "READY",
          lastIndexedSha: result.indexedSha,
          lastIndexedAt: new Date(),
          graphIndexError: null,
        },
      }),
    ]);

    return { status: "indexed", graphRunId: runRow.id };
  } catch (err) {
    lockSignal.throwIfAborted();
    if (signal.aborted) {
      await prisma.$transaction([
        prisma.graphIndexRun.updateMany({
          where: { id: runRow.id, projectId, status: "INDEXING" },
          data: { status: "SKIPPED", completedAt: new Date() },
        }),
        prisma.project.updateMany({
          where: { id: projectId, deletedAt: null, repoStatus: "INDEXING" },
          data: { repoStatus: "READY" },
        }),
      ]);
      signal.throwIfAborted();
    }
    const errorMessage = publicFailureText(err, {
      phase: "graph_index",
      runId: auditRunId,
      projectId,
    });

    await prisma.$transaction([
      prisma.graphIndexRun.update({
        where: { id: runRow.id },
        data: {
          status: "FAILED",
          errorMessage,
          completedAt: new Date(),
        },
      }),
      prisma.project.update({
        where: { id: projectId },
        data: {
          repoStatus: "FAILED",
          graphIndexError: errorMessage,
        },
      }),
    ]);

    return { status: "failed", graphRunId: runRow.id, errorMessage };
  }
}
