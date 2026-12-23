import { Worker, type Job } from "bullmq";

import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";
import {
  WATCHDOG_MAX_RETRIES,
  WATCHDOG_PREPARING_STALE_MS,
  WATCHDOG_SCAN_LIMIT,
  WATCHDOG_SNAPSHOT_TTL_SECONDS,
  WATCHDOG_STALE_MS,
} from "@/lib/watchdog-constants";
import {
  OPAQUE_PROGRESS_STATUSES,
  PROGRESS_TRACKED_STATUSES,
  isPreparingStatus,
  isProgressTrackedStatus,
} from "@/lib/audit/run-statuses";
import { SourceDisconnectedError } from "@/lib/github/credentials";
import { transitionRun } from "@/lib/audit/run-transitions";
import { publicFailureNote } from "@/lib/audit/failure-text";
import type { AuditRunFailedPhase, AuditRunStatus, Prisma } from "@/generated/prisma";

import { getRedisConnection } from "./client";
import { getAuditQueue } from "./audit-queue";
import { listQueuedRunIds } from "./run-jobs";
import { getRepoCloneQueue } from "./repo-clone-queue";
import { getGraphIndexQueue } from "./graph-index-queue";
import { withProjectOwner } from "./project-work";
import { getPromptGenerationQueue } from "./prompt-generation-queue";
import { enqueueSigned, readSignedJobData } from "./signing";
import {
  addWatchdogScanJob,
  type WatchdogScanJobData,
} from "./watchdog-queue";

const WATCHDOG_REGISTER_MAX_ATTEMPTS = 5;
const WATCHDOG_REGISTER_RETRY_BASE_DELAY_MS = 5_000;

// Routine per-scan lines are `debug` (the scan runs every 5 min → ~288/day of
// pure noise at `info`). A low-frequency rollup keeps an operator liveness
// signal: emitted hourly, or immediately on any scan that requeues/fails a run.
const WATCHDOG_ROLLUP_INTERVAL_MS = 60 * 60 * 1000;
let lastRollupAt = 0;

interface RegisterWatchdogScanJobOptions {
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  addScanJob?: () => Promise<void>;
}

function snapshotKey(auditRunId: string): string {
  return `watchdog:snapshot:${auditRunId}`;
}

const STATUS_TO_FAILED_PHASE: Partial<
  Record<AuditRunStatus, AuditRunFailedPhase>
> = {
  PREPARING_CLONE: "CLONE",
  PREPARING_INDEX: "INDEX",
  PREPARING_PROMPTS: "PROMPTS",
  PREPARING_CHECKLIST: "CHECKLIST_COMPILE",
  PENDING: "AUDIT",
  RUNNING: "AUDIT",
  PARSING: "AUDIT",
  REFINING: "REFINE",
  RECONCILING: "RECONCILE",
};

export async function requeueForPhase(
  auditRunId: string,
  status: AuditRunStatus,
  projectId: string,
  retryCount: number
): Promise<void> {
  const options = { jobId: `${auditRunId}-watchdog-retry-${retryCount}` };
  if (status === "PREPARING_CLONE") {
    await enqueueSigned(getRepoCloneQueue(), `watchdog-clone-${auditRunId}-${retryCount}`, {
      projectId,
      auditRunId,
    }, options);
    return;
  }
  if (status === "PREPARING_INDEX") {
    await enqueueSigned(
      getGraphIndexQueue(),
      `watchdog-index-${auditRunId}-${retryCount}`,
      {
        projectId,
        auditRunId,
        triggeredBy: "manual-retry",
      },
      options
    );
    return;
  }
  if (status === "PREPARING_PROMPTS") {
    await enqueueSigned(
      getPromptGenerationQueue(),
      `watchdog-prompts-${auditRunId}-${retryCount}`,
      {
        projectId,
        auditRunId,
      },
      options
    );
    return;
  }
  // The first producer of PREPARING_CHECKLIST must add a dedicated branch.
  // PENDING / RUNNING / PARSING / REFINING / RECONCILING → audit worker continueRun
  await enqueueSigned(
    getAuditQueue(),
    `watchdog-retry-${auditRunId}`,
    { auditRunId, continueRun: true },
    options
  );
}

const scanFields = {
  id: true,
  status: true,
  projectId: true,
  project: { select: { disconnectedAt: true } },
  updatedAt: true,
  lastProgressAt: true,
  retryCount: true,
} satisfies Prisma.AuditRunSelect;

type ScanRun = Prisma.AuditRunGetPayload<{ select: typeof scanFields }>;

async function* staleCandidates(preparingStaleBefore: Date) {
  // Heartbeats can keep updatedAt fresh despite a frozen progress clock.
  // Indexing has a liveness heartbeat but no progress clock, so it uses
  // updatedAt along with clone and the queued PENDING wait.
  const queries: Prisma.AuditRunWhereInput[] = [
    {
      status: { in: [...PROGRESS_TRACKED_STATUSES] },
      deletedAt: null,
      OR: [
        { lastProgressAt: { lt: preparingStaleBefore } },
        { lastProgressAt: null, updatedAt: { lt: preparingStaleBefore } },
      ],
    },
    {
      status: { in: [...OPAQUE_PROGRESS_STATUSES] },
      deletedAt: null,
      updatedAt: { lt: preparingStaleBefore },
    },
  ];
  const seen = new Set<string>();
  for (const query of queries) {
    let cursor: Pick<ScanRun, "updatedAt" | "id"> | undefined;
    while (true) {
      const page: ScanRun[] = await prisma.auditRun.findMany({
        where: cursor ? {
          ...query,
          AND: [{ OR: [
            { updatedAt: { gt: cursor.updatedAt } },
            { updatedAt: cursor.updatedAt, id: { gt: cursor.id } },
          ] }],
        } : query,
        select: scanFields,
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: WATCHDOG_SCAN_LIMIT,
      });
      if (!page.length) break;

      // A write (including our own retry) can move a row to a later page
      // or the other scan. Advance on the pair we read, even if it moved.
      const last = page[page.length - 1];
      cursor = { updatedAt: last.updatedAt, id: last.id };
      for (const run of page) {
        if (seen.has(run.id)) continue;
        seen.add(run.id);
        const watchedAt = isProgressTrackedStatus(run.status) ? run.lastProgressAt ?? run.updatedAt : run.updatedAt;
        yield { ...run, watchedAt };
      }
      if (page.length < WATCHDOG_SCAN_LIMIT) break;
    }
  }
}

// A later scan can already have stored evidence of new progress when this
// scan finishes its enqueue. Consume only the snapshot we actually compared.
const CLEAR_SNAPSHOT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

function retryGuard(run: ScanRun): Prisma.AuditRunWhereInput {
  return { id: run.id, deletedAt: null, retryCount: run.retryCount, status: run.status };
}

function failureGuard(run: ScanRun): Prisma.AuditRunWhereInput {
  const clock = isProgressTrackedStatus(run.status)
    ? { lastProgressAt: run.lastProgressAt, ...(run.lastProgressAt ? {} : { updatedAt: run.updatedAt }) }
    : { updatedAt: run.updatedAt };
  return {
    ...retryGuard(run),
    ...clock,
    // A page can outlive a disconnect. A refusal from the queue itself
    // remains authoritative even if the page had no disconnect timestamp.
    ...(run.project?.disconnectedAt && { project: { disconnectedAt: { not: null } } }),
  };
}

async function failStaleRun(run: ScanRun, disconnected: boolean): Promise<boolean> {
  const failedPhase = STATUS_TO_FAILED_PHASE[run.status];
  const applied = await transitionRun(
    run.id,
    "FAILED",
    { worker: "WatchdogWorker", guard: failureGuard(run) },
    {
      failedPhase,
      errorMessage: disconnected
        ? publicFailureNote("This project's source is disconnected. Reconnect it, then start a new run.")
        : publicFailureNote("Watchdog: max retries exceeded"),
      completedAt: new Date(),
    }
  );
  // Recovery-system failures do not send failed-run emails.
  if (applied) {
    log.error("[WatchdogWorker] Stuck run failed", {
      auditRunId: run.id, status: run.status, failedPhase, disconnected,
      retryCount: run.retryCount, maxRetries: WATCHDOG_MAX_RETRIES,
    });
  }
  return applied;
}

// Manual retries have no AuditRun for the main scan to recover. Even moving
// to delayed can fail after a session loss, exhausting the only attempt.
// Use the route's job id and the same owner lock that spans its enqueue.
async function recoverPendingGraphRetries(before: Date) {
  const pending = {
    status: "PENDING", triggeredBy: "manual-retry", auditRunId: null,
    createdAt: { lt: before },
  } as const;
  let cursor: string | undefined;
  for (;;) {
    const page: { id: string; projectId: string }[] = await prisma.graphIndexRun.findMany({
      where: { ...pending, ...(cursor && { id: { gt: cursor } }) },
      select: { id: true, projectId: true },
      orderBy: { id: "asc" },
      take: WATCHDOG_SCAN_LIMIT,
    });
    for (const { id, projectId } of page) {
      await withProjectOwner(projectId, () => undefined, async ({ db }) => {
        const job = await withTimeout(getGraphIndexQueue().getJob(`graph-retry-${id}`), REDIS_TIMEOUT_MS);
        if (job) {
          const state = await withTimeout(job.getState(), REDIS_TIMEOUT_MS);
          if (state !== "failed" && state !== "completed") return;
        }
        // Neither a later attempt nor a row that advanced during this scan
        // belongs to this repair. Leave the project and its other jobs alone.
        const closed = await db.graphIndexRun.updateMany({
          where: { ...pending, id, projectId },
          data: { status: "FAILED", completedAt: new Date(), errorMessage: "Graph indexing could not start." },
        });
        if (closed.count) log.warn("graph_retry_abandoned", { projectId, graphIndexRunId: id });
      });
    }
    if (page.length < WATCHDOG_SCAN_LIMIT) return;
    cursor = page[page.length - 1].id;
  }
}

export async function processWatchdogScanJob(
  job?: Job<WatchdogScanJobData>
): Promise<void> {
  if (job) {
    readSignedJobData(job, "WatchdogWorker");
  }

  const now = Date.now();
  const activeStaleBefore = new Date(now - WATCHDOG_STALE_MS);
  const preparingStaleBefore = new Date(now - WATCHDOG_PREPARING_STALE_MS);

  // The shared Redis client retries indefinitely. Keep one more attempt
  // after a hung command, then skip Redis until a reply frees a slot or a
  // new scan begins. An enqueue can settle late, hence the stable job id.
  let outstanding = 0;
  const redisAvailable = () => outstanding < 2;
  function redisWait<T>(issue: () => Promise<T>): Promise<T> {
    outstanding++;
    const command = Promise.resolve().then(issue).finally(() => { outstanding--; });
    return withTimeout(command, REDIS_TIMEOUT_MS);
  }
  let queuedIds: Promise<Set<string>> | undefined;
  log.debug("[WatchdogWorker] Scan started", {
    activeStaleBefore: activeStaleBefore.toISOString(),
    preparingStaleBefore: preparingStaleBefore.toISOString(),
  });

  let scanned = 0;
  let staleConfirmed = 0;
  let requeued = 0;
  let failed = 0;

  for await (const run of staleCandidates(preparingStaleBefore)) {
    const staleBefore = isPreparingStatus(run.status)
      ? preparingStaleBefore
      : activeStaleBefore;
    if (run.watchedAt >= staleBefore) {
      // Surfaced by the broad query window but not yet stale for its phase.
      continue;
    }
    // Counts only runs that passed the per-phase stale threshold — the broad query
    // window also includes active phases that are not yet stale.
    scanned += 1;

    try {
      const key = snapshotKey(run.id);
      if (run.project?.disconnectedAt) {
        if (await failStaleRun(run, true)) {
          failed++;
          if (redisAvailable()) await redisWait(() => getRedisConnection().del(key));
        }
        continue;
      }

      if (!redisAvailable()) continue;
      const redis = getRedisConnection();
      const watchedSnapshot = run.watchedAt.toISOString();
      const previousSnapshot = await redisWait(() => redis.get(key));
      if (!previousSnapshot) {
        await redisWait(() => redis.set(key, watchedSnapshot, "EX", WATCHDOG_SNAPSHOT_TTL_SECONDS, "NX"));
        continue;
      }
      const clearSnapshot = () => redisWait(() => redis.eval(CLEAR_SNAPSHOT, 1, key, previousSnapshot));
      if (previousSnapshot !== watchedSnapshot) {
        if (previousSnapshot < watchedSnapshot) await clearSnapshot();
        continue;
      }

      staleConfirmed++;
      // A queued run may have waited hours for the single audit worker.
      // Leave it alone even if its entire retry budget has already been spent.
      // Each of the four queues gets a separate read timeout. Bound the
      // whole listing too, and share even a rejected read across the scan.
      queuedIds ??= withTimeout(listQueuedRunIds(), 5 * REDIS_TIMEOUT_MS);
      if ((await queuedIds).has(run.id)) continue;

      if (run.retryCount >= WATCHDOG_MAX_RETRIES) {
        if (await failStaleRun(run, false)) failed++;
        await clearSnapshot();
        continue;
      }

      // A transient enqueue failure preserves both the retry and the snapshot.
      // Racing scans submit the same job id and only one can spend the retry.
      const nextRetry = run.retryCount + 1;
      try {
        await redisWait(() => requeueForPhase(run.id, run.status, run.projectId, nextRetry));
      } catch (error) {
        if (!(error instanceof SourceDisconnectedError)) throw error;
        if (await failStaleRun(run, true)) failed++;
        await clearSnapshot();
        continue;
      }

      // The accepted worker can already have heartbeated in this phase.
      // Charge this retry once even if the stale clock moved in the meantime.
      const write = await prisma.auditRun.updateMany({
        where: retryGuard(run),
        data: { retryCount: nextRetry },
      });
      if (write.count !== 1) continue;
      requeued++;
      log.warn("[WatchdogWorker] Stuck run re-queued", {
        auditRunId: run.id, status: run.status,
        retryCount: nextRetry, maxRetries: WATCHDOG_MAX_RETRIES,
      });
      await clearSnapshot();
    } catch (error) {
      log.error("[WatchdogWorker] Could not recover run", {
        auditRunId: run.id,
        status: run.status,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (redisAvailable()) {
    try {
      await recoverPendingGraphRetries(preparingStaleBefore);
    } catch (error) {
      // An unavailable queue is not evidence that the job has ended.
      log.warn("graph_retry_recovery_deferred", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Liveness rollup: on any actionable scan (a requeue or a fail), or at most
  // once an hour when quiet, so "is the watchdog alive?" stays answerable
  // without the per-scan flood. `now` is the scan-start timestamp captured above.
  const tookAction = requeued > 0 || failed > 0;
  if (tookAction || now - lastRollupAt >= WATCHDOG_ROLLUP_INTERVAL_MS) {
    lastRollupAt = now;
    log.info("[WatchdogWorker] Heartbeat", {
      scannedRuns: scanned,
      staleConfirmed,
      requeued,
      failed,
    });
  }
}

export async function registerWatchdogScanJobWithRetry({
  maxAttempts = WATCHDOG_REGISTER_MAX_ATTEMPTS,
  retryBaseDelayMs = WATCHDOG_REGISTER_RETRY_BASE_DELAY_MS,
  addScanJob = addWatchdogScanJob,
}: RegisterWatchdogScanJobOptions = {}): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await addScanJob();
      log.info("[WatchdogWorker] Repeating scan job registered", {
        attempt,
      });
      return;
    } catch (error) {
      log.error("[WatchdogWorker] Failed to register repeating job", {
        attempt,
        maxAttempts,
        error: error instanceof Error ? error.message : String(error),
      });

      if (attempt >= maxAttempts) {
        throw error;
      }

      await new Promise((resolve) =>
        setTimeout(resolve, retryBaseDelayMs * attempt)
      );
    }
  }
}

let worker: Worker<WatchdogScanJobData> | null = null;

export function startWatchdogWorker(): Worker<WatchdogScanJobData> {
  if (worker) return worker;

  void registerWatchdogScanJobWithRetry().catch((error) => {
    log.error("[WatchdogWorker] Giving up — watchdog disabled", {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
  });

  worker = new Worker<WatchdogScanJobData>("watchdog", processWatchdogScanJob, {
    connection: getRedisConnection(),
    concurrency: 1,
  });

  worker.on("completed", (job) => {
    // debug, not info: a scan completes every 5 min — the per-scan Heartbeat
    // rollup inside processWatchdogScanJob is the info-level liveness signal.
    log.debug("[WatchdogWorker] Job completed", { jobId: job.id });
  });

  worker.on("failed", (job, error) => {
    log.error("[WatchdogWorker] Job failed", {
      jobId: job?.id,
      error: error.message,
    });
  });

  return worker;
}

export async function stopWatchdogWorker(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
}
