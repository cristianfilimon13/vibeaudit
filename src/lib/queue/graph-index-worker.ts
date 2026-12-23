import { Worker, type Job } from "bullmq";

import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { GRAPH_INDEX_STEP_DEADLINE_MS } from "@/lib/watchdog-constants";
import { DeferProjectJob, processProjectJob, projectOwner } from "./project-work";
import { validateEnv } from "@/lib/env";
import { ensureSafeClone } from "@/lib/github/ensure-safe-clone";
import { resolveLocalPath } from "@/lib/github/repo-manager";

import { publicFailureText } from "@/lib/audit/failure-text";
import { indexRepo } from "@/lib/audit/graph/indexer";
import { isGraphStoreCurrent } from "@/lib/audit/graph/sqlite";
import { getRepoSizeBytes } from "@/lib/audit/graph/repo-size";
import { describeGraphError } from "@/lib/audit/graph/wrapper-contract";
import { transitionRun } from "@/lib/audit/run-transitions";
import { watchRunCancellation } from "@/lib/audit/run-cancellation";
import { isRunCanceled } from "@/lib/audit/run-checks";
import { ACTIVE_AUDIT_STATUSES } from "@/lib/audit/run-statuses";
import { projectNeedsPromptGeneration } from "@/lib/audit/prompt-generator";

import { getRedisConnection } from "./client";
import { handleDeadLetteredJob } from "./dead-letter";
import { PRIOR_RUN, recordPreparationFailure } from "./preparation-failure";
import type { GraphIndexJobData } from "./graph-index-queue";
import { getPromptGenerationQueue } from "./prompt-generation-queue";
import { getAuditQueue } from "./audit-queue";
import { leaveIndexingAtRest, REFUSED_INDEX_ENTRY } from "./project-at-rest";
import { enqueueProjectJob, readSignedJobData } from "./signing";

const HEARTBEAT_INTERVAL_MS = 60_000;
const WORKER = { worker: "GraphIndexWorker" } as const;

async function handoffToPostIndex(
  projectId: string,
  step: IndexStep
): Promise<void> {
  const { auditRunId, legacyAutoStart } = step;
  step.successor = "PROMPTS";
  if (await isRunCanceled(auditRunId, "GraphIndexWorker")) return;

  // Both paths read prompt coverage, not status, like derivePhase and the clone
  // handoff: a canceled generation resets `promptGenerationStatus` to PENDING
  // while its prompts stay, and a COMPLETED status never re-fires for a newly
  // active domain.
  if (auditRunId) {
    if (!(await projectNeedsPromptGeneration(projectId))) {
      step.successor = "AUDIT";
      const ok = await transitionRun(auditRunId, "PENDING", WORKER);
      if (!ok) return;
      await enqueueProjectJob(
        getAuditQueue(),
        `audit-${auditRunId}`,
        { auditRunId },
        { jobId: auditRunId }
      );
      log.info("[GraphIndexWorker] handoff → audit (prompts already complete)", {
        projectId,
        auditRunId,
      });
      return;
    }

    const ok = await transitionRun(auditRunId, "PREPARING_PROMPTS", WORKER);
    if (!ok) return;
    await enqueueProjectJob(getPromptGenerationQueue(), "generate-prompts", {
      projectId,
      auditRunId,
    });
    log.info("[GraphIndexWorker] handoff → prompt-generation", {
      projectId,
      auditRunId,
    });
    return;
  }

  // Legacy path: no AuditRun. Only an auto-start project that still needs prompts
  // continues the chain — once every active prompt exists there is no successor
  // without an AuditRun to advance.
  if (legacyAutoStart && (await projectNeedsPromptGeneration(projectId))) {
    await enqueueProjectJob(getPromptGenerationQueue(), "generate-prompts", { projectId });
    log.info("[GraphIndexWorker] legacy handoff → prompt-generation", { projectId });
  }
}

export async function processGraphIndexJob(job: Job<GraphIndexJobData>, token?: string): Promise<void> {
  const data = readSignedJobData(
    job,
    "GraphIndexWorker"
  );
  const { projectId, auditRunId, graphIndexRunId } = data;
  return processProjectJob(job, token, projectId, { ownAuditRunId: auditRunId }, async (owner) => {
    if (!graphIndexRunId) {
      // A connection may disappear after the row was opened. Resume that
      // project/run's interrupted step on redelivery, under a new session.
      try {
        const interrupted = await owner.db.graphIndexRun.findFirst({
          where: {
            projectId,
            auditRunId: auditRunId ?? null,
            // A watchdog retry carries the run id but changes the trigger.
            // Unlinked jobs must not take over another kind of manual step.
            triggeredBy: auditRunId ? { in: ["post-clone", "manual-retry"] } : data.triggeredBy,
            status: "INDEXING",
          },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        await indexProject(job, { ...data, graphIndexRunId: interrupted?.id });
        return;
      } catch (error) {
        if (!owner.signal.aborted) throw error;
        log.warn("graph_index_lock_lost", { projectId, auditRunId });
        throw new DeferProjectJob();
      }
    }

    // The route may have closed the row after an ambiguous enqueue. A job
    // whose only attempt lost its connection must remain deliverable, but
    // only as long as this particular row still owns unfinished work.
    const unfinished = () => owner.db.graphIndexRun.findFirst({
      where: {
        id: graphIndexRunId, projectId, triggeredBy: "manual-retry",
        status: { in: ["PENDING", "INDEXING"] },
      },
      select: { id: true },
    });
    try {
      if (await unfinished()) await indexProject(job, data);
    } catch (error) {
      const pending = owner.signal.aborted || await unfinished().catch(() => true);
      if (!pending) throw error;
      log.warn("graph_retry_deferred", { projectId, graphIndexRunId, error: String(error) });
      throw new DeferProjectJob();
    }
  });
}

async function indexProject(
  job: Job<GraphIndexJobData>,
  { projectId, auditRunId, triggeredBy, graphIndexRunId }: GraphIndexJobData
) {
  const { db: prisma, signal: lockSignal } = projectOwner(projectId);
  const env = validateEnv();

  log.info("[GraphIndexWorker] starting", { projectId, auditRunId, triggeredBy });

  const project = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: {
      id: true,
      repoType: true,
      repoPath: true,
      lastIndexedSha: true,
      autoStartFirstAudit: true,
      ...(!auditRunId && { auditRuns: PRIOR_RUN }),
      userId: true,
      name: true,
    },
  });

  if (!project) {
    if (graphIndexRunId) {
      await prisma.graphIndexRun.updateMany({
        where: { id: graphIndexRunId, projectId, status: { in: ["PENDING", "INDEXING"] } },
        data: { status: "SKIPPED", completedAt: new Date() },
      });
    }
    log.warn("[GraphIndexWorker] project not found, skipping", { projectId });
    return;
  }

  if (auditRunId) {
    const ok = await transitionRun(auditRunId, "PREPARING_INDEX", WORKER, {
      failedPhase: null,
      errorMessage: null,
    });
    if (!ok) {
      // The run was canceled or failed before this job started. The clone
      // worker set INDEXING before it queued the job; nothing else ends it.
      // This job is active while it runs here, so it must not count as
      // another owner of the step. The mark comes first: another refused job
      // of the project that is active at the same time then sees it.
      if (graphIndexRunId) {
        await prisma.graphIndexRun.updateMany({
          where: { id: graphIndexRunId, projectId, auditRunId, status: "INDEXING" },
          data: { status: "SKIPPED", completedAt: new Date() },
        });
      }
      await withTimeout(job.updateProgress(REFUSED_INDEX_ENTRY), REDIS_TIMEOUT_MS);
      await leaveIndexingAtRest(projectId, { exceptJobId: job.id });
      return;
    }
  }

  const repoPath = resolveLocalPath({
    id: project.id,
    repoType: project.repoType,
    repoPath: project.repoPath,
  });

  // The first read can need a rebuild of an old clone. It belongs to this
  // index step, so the same watcher and heartbeat cover it and the indexer.
  const watcher = auditRunId ? await watchRunCancellation(auditRunId) : null;
  const stopHeartbeat = startRunHeartbeat(auditRunId);
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort(new Error("Graph indexing exceeded the 20 minute limit."));
  }, GRAPH_INDEX_STEP_DEADLINE_MS);
  const signal = AbortSignal.any([lockSignal, deadline.signal, ...(watcher ? [watcher.signal] : [])]);
  const step: IndexStep = {
    auditRunId,
    triggeredBy,
    graphIndexRunId,
    legacyAutoStart: !auditRunId && triggeredBy === "post-clone" &&
      project.autoStartFirstAudit && !project.auditRuns?.length,
  };
  try {
    signal.throwIfAborted();
    await ensureSafeClone(project, signal);
    signal.throwIfAborted();

    const sizeBytes = await getRepoSizeBytes(repoPath, signal);
    signal.throwIfAborted();
    const capBytes = env.AUDIT_GRAPH_MAX_REPO_MB * 1024 * 1024;
    if (sizeBytes > capBytes) {
      log.warn("[GraphIndexWorker] repo over cap — marking READY_NO_GRAPH", {
        projectId,
        sizeBytes,
        capBytes,
      });
      const skipSummary = { reason: "repo-over-cap", sizeBytes, capBytes };
      const skipRunOp = graphIndexRunId
        ? prisma.graphIndexRun.update({
            where: { id: graphIndexRunId, projectId },
            data: {
              auditRunId: auditRunId ?? null,
              status: "SKIPPED",
              triggeredBy,
              summary: skipSummary,
              completedAt: new Date(),
            },
          })
        : prisma.graphIndexRun.create({
            data: {
              projectId,
              auditRunId: auditRunId ?? null,
              status: "SKIPPED",
              triggeredBy,
              summary: skipSummary,
            },
          });
      await prisma.$transaction([
        skipRunOp,
        prisma.project.update({
          where: { id: projectId },
          data: {
            repoStatus: "READY_NO_GRAPH",
            graphSkipped: true,
            graphIndexError: null,
          },
        }),
      ]);
      clearTimeout(timer);
      await handoffToPostIndex(projectId, step);
      return;
    }

    // "INDEXING" is included so the post-clone handoff (repo-clone-worker sets INDEXING
    // before enqueueing this job) doesn't deadlock — the worker is allowed to re-acquire
    // a status it logically already owns. The project session serializes writers.
    const acquired = await prisma.project.updateMany({
      where: {
        id: projectId,
        repoStatus: { in: ["READY", "READY_NO_GRAPH", "FAILED", "PENDING", "CLONING", "INDEXING"] },
      },
      data: { repoStatus: "INDEXING", graphIndexError: null },
    });

    if (acquired.count !== 1) {
      log.warn(
        "[GraphIndexWorker] another indexer holds the lock — skipping",
        { projectId, triggeredBy }
      );
      if (graphIndexRunId) {
        await prisma.graphIndexRun.update({
          where: { id: graphIndexRunId, projectId },
          data: {
            status: "SKIPPED",
            errorMessage: "another indexer was active",
            completedAt: new Date(),
          },
        });
      }
      return;
    }

    signal.throwIfAborted();
    const runRow = graphIndexRunId
      ? await prisma.graphIndexRun.update({
          where: { id: graphIndexRunId, projectId },
          data: {
            auditRunId: auditRunId ?? null,
            status: "INDEXING",
            triggeredBy,
            prevIndexedSha: project.lastIndexedSha,
            startedAt: new Date(),
          },
          select: { id: true },
        })
      : await prisma.graphIndexRun.create({
          data: {
            projectId,
            auditRunId: auditRunId ?? null,
            status: "INDEXING",
            triggeredBy,
            prevIndexedSha: project.lastIndexedSha,
            startedAt: new Date(),
          },
          select: { id: true },
        });

    step.graphIndexRunId = runRow.id;
    // A missing, empty or behind store needs a full index, whatever
    // `lastIndexedSha` says.
    const current = await isGraphStoreCurrent(projectId, project.lastIndexedSha);
    if (!current && project.lastIndexedSha) {
      log.info("[GraphIndexWorker] graph store missing or behind — full index", {
        projectId,
        lastIndexedSha: project.lastIndexedSha,
      });
    }
    signal.throwIfAborted();
    const result = await indexRepo(projectId, repoPath, {
      incremental: current,
      prevSha: current ? project.lastIndexedSha : null,
      signal,
    });
    signal.throwIfAborted();

    await prisma.$transaction([
      prisma.graphIndexRun.update({
        where: { id: runRow.id, projectId },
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

    log.info("[GraphIndexWorker] complete", {
      projectId,
      durationMs: result.durationMs,
    });

    clearTimeout(timer);
    await handoffToPostIndex(projectId, step);
  } catch (err) {
    lockSignal.throwIfAborted();
    // A queue outage after commit cannot undo a completed or skipped index.
    // The index worker still owns the handoff until its successor is queued.
    if (step.successor) {
      if (watcher?.signal.aborted) return;
      const failed = await recordPreparationFailure({
        ...WORKER,
        project,
        auditRunId,
        legacyAutoStart: step.legacyAutoStart,
        failedPhase: step.successor,
        reason: "launch_failed",
        errorMessage: publicFailureText(err, { phase: "launch", runId: auditRunId, projectId }),
      });
      if (!failed) return;
      throw err;
    }
    // The watcher saw a terminal run, so this error is the stop it asked for,
    // whatever its class: there is no failure to record. The signal decides, not
    // the class of the error: it aborts only for the run of this job.
    if (watcher?.signal.aborted) {
      log.info("[GraphIndexWorker] index stopped — run no longer active", {
        projectId,
        auditRunId,
      });
      await leaveIndexStepAtRest(projectId, job, step);
      return;
    }
    const cause = deadline.signal.aborted ? deadline.signal.reason : err;
    const failed = await recordIndexFailure(cause, project, job, step);
    if (!failed) return;
    throw cause;
  } finally {
    clearTimeout(timer);
    watcher?.stop();
    stopHeartbeat();
  }
}

/**
 * Keeps the row of the run fresh for the watchdog. Written only while the run is
 * active: a cancel during the index step stops the writes on the run's row.
 * Returns the function that stops it.
 */
function startRunHeartbeat(auditRunId: string | undefined): () => void {
  if (!auditRunId) return () => {};
  const heartbeat = setInterval(() => {
    void prisma.auditRun
      .updateMany({
        where: { id: auditRunId, status: { in: [...ACTIVE_AUDIT_STATUSES] } },
        data: { updatedAt: new Date() },
      })
      .catch((err) => {
        log.warn("[GraphIndexWorker] heartbeat update failed", {
          auditRunId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }, HEARTBEAT_INTERVAL_MS);
  return () => clearInterval(heartbeat);
}

type IndexStep = Pick<GraphIndexJobData, "auditRunId" | "triggeredBy" | "graphIndexRunId"> & {
  successor?: "PROMPTS" | "AUDIT";
  legacyAutoStart: boolean;
};

/**
 * Ends the index step of a run that is already terminal, without a failure. The
 * index row has no canceled status: SKIPPED closes it, unless it has its result
 * already. The project goes back to rest, unless another job owns INDEXING.
 *
 * A cleanup error is not a failure of the run either. It is logged, and the
 * project can stay INDEXING: the next launch starts from that status as well.
 */
async function leaveIndexStepAtRest(
  projectId: string,
  job: Job<GraphIndexJobData>,
  { auditRunId, graphIndexRunId }: IndexStep
): Promise<void> {
  try {
    if (graphIndexRunId) {
      await projectOwner(projectId).db.graphIndexRun.updateMany({
        where: { id: graphIndexRunId, projectId, status: { in: ["PENDING", "INDEXING"] } },
        data: {
          status: "SKIPPED",
          errorMessage: "the run ended before the index finished",
          completedAt: new Date(),
        },
      });
    }
    // Like a job refused at entry: this one is still active in BullMQ, but it
    // owns no index step any more. The mark comes before the queue read, so of
    // two such jobs at once, the second sees the first one's mark.
    await withTimeout(job.updateProgress(REFUSED_INDEX_ENTRY), REDIS_TIMEOUT_MS);
    await leaveIndexingAtRest(projectId, { exceptJobId: job.id });
  } catch (error) {
    log.error("[GraphIndexWorker] cancel cleanup failed", {
      projectId,
      auditRunId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

type IndexProject = { id: string; userId: string; name: string };

/**
 * Ends the index step as FAILED on every row that shows it. A job that fails
 * before it has a `GraphIndexRun` row gets one, already FAILED.
 *
 * The run goes first, because its transition decides. A run that is already
 * terminal (a cancel the watcher had not seen yet) refuses FAILED. The step then
 * ends at rest with no failure effects, and the function returns false: the job
 * must end without an error. A job with no run has nothing to lose that race to.
 */
async function recordIndexFailure(
  err: unknown,
  project: IndexProject,
  job: Job<GraphIndexJobData>,
  step: IndexStep
): Promise<boolean> {
  const projectId = project.id;
  const { auditRunId, triggeredBy, graphIndexRunId } = step;
  // The project owner reads all three rows and the email. Only the operator's
  // log gets the subprocess traceback.
  const errorMessage = publicFailureText(err, { phase: "graph_index", runId: auditRunId, projectId });
  const failed = await recordPreparationFailure({
    ...WORKER,
    project,
    auditRunId,
    legacyAutoStart: step.legacyAutoStart,
    failedPhase: "INDEX",
    reason: "graph_failed",
    errorMessage,
    writeStep: async (tx) => {
      const failure = { status: "FAILED", errorMessage, completedAt: new Date() } as const;
      if (graphIndexRunId) {
        await tx.graphIndexRun.update({ where: { id: graphIndexRunId, projectId }, data: failure });
      } else {
        await tx.graphIndexRun.create({
          data: { projectId, auditRunId: auditRunId ?? null, triggeredBy, ...failure },
        });
      }
      await tx.project.update({
        where: { id: projectId },
        data: { repoStatus: "FAILED", graphIndexError: errorMessage },
      });
      return true;
    },
    afterTransition: async (accepted) => {
      if (!accepted) await leaveIndexStepAtRest(projectId, job, step);
    },
  });
  if (!failed) {
    log.info("[GraphIndexWorker] index failed on a run that is already terminal", {
      projectId,
      auditRunId,
      error: describeGraphError(err),
    });
    return false;
  }
  log.error("[GraphIndexWorker] failure", { projectId, error: describeGraphError(err) });
  return true;
}

let worker: Worker<GraphIndexJobData> | null = null;

export function startGraphIndexWorker(): Worker<GraphIndexJobData> {
  if (worker) return worker;

  const env = validateEnv();

  worker = new Worker<GraphIndexJobData>("graph-index", processGraphIndexJob, {
    connection: getRedisConnection(),
    concurrency: env.AUDIT_GRAPH_CONCURRENT_INDEX,
  });

  worker.on("completed", (job) => {
    log.info("[GraphIndexWorker] job completed", { jobId: job.id });
  });
  worker.on("failed", (job, error) => {
    log.error("[GraphIndexWorker] job failed", {
      jobId: job?.id,
      error: error?.message,
    });
    return handleDeadLetteredJob({
      job,
      queue: "graph-index",
      failedPhase: "INDEX",
      error: error ?? new Error("unknown graph-index failure"),
    }).catch((e) =>
      log.error("[GraphIndexWorker] dead-letter handling failed", {
        error: e instanceof Error ? e.message : String(e),
      })
    );
  });

  return worker;
}

export async function stopGraphIndexWorker(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
}
