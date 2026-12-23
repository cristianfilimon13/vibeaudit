import { log } from "@/lib/logger";
import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";
import { getAuditQueue } from "./audit-queue";
import { getRepoCloneQueue } from "./repo-clone-queue";
import { getGraphIndexQueue } from "./graph-index-queue";
import { getPromptGenerationQueue } from "./prompt-generation-queue";
import { leaveIndexingAtRest } from "./project-at-rest";
import { withProjectOwner } from "./project-work";
import { isTrustedJob, type QueueJobLike } from "./signing";

/**
 * Job states that are safe to remove: nothing is holding a lock on them.
 *
 * `active` is deliberately absent. Removing a job mid-processing corrupts the
 * worker's lock bookkeeping. Audit, prompt-generation, repo-clone and
 * graph-index workers stop active work through their cancellation signal
 * or the next checkpoint. The sweep only handles jobs waiting to start.
 */
// BullMQ 6 keeps waiting jobs in the wait list when the queue is paused.
const REMOVABLE_STATES = ["waiting", "delayed", "prioritized"] as const;

type PendingJob = QueueJobLike<{ auditRunId?: string; projectId?: string }> & {
  remove: () => Promise<unknown>;
};

type SweepableQueue = {
  getJobs: (states: readonly string[]) => Promise<PendingJob[]>;
};

/**
 * Drop every queued job belonging to a run across all four run queues.
 *
 * A canceled run's entries are already inert — the audit worker refuses terminal
 * runs at job start — so this is hygiene, not correctness: it stops canceled runs
 * from being re-delivered and keeps watchdog duplicates
 * (`<runId>-watchdog-retry-N`) from accumulating behind a run nobody wants.
 *
 * One removal has an effect: a queued index job. The clone worker set the
 * project to INDEXING before it queued the job, so the sweep puts the project
 * back at rest (INDEXING → READY) in place of the worker that will not run.
 * If another worker still owns the project, keep the index job queued. It
 * will see the canceled run at entry and finish the cleanup under the lock.
 *
 * Job data counts only after the signature verifies, or with enforcement off.
 * A job that names the run is removed either way, but the `projectId` of a job
 * that is not trusted (a bad signature with enforcement on) is never used.
 *
 * Never throws. Cancel is a user action and must succeed even when Redis is
 * unreachable; the guard at job start remains the actual safety net.
 *
 * @returns how many jobs were removed
 */
export async function removeQueuedJobsForRun(
  auditRunId: string,
  canceledProjectId?: string
): Promise<number> {
  const graphIndexQueue = getGraphIndexQueue() as unknown as SweepableQueue;
  const queues: SweepableQueue[] = [
    getAuditQueue() as unknown as SweepableQueue,
    getRepoCloneQueue() as unknown as SweepableQueue,
    graphIndexQueue,
    getPromptGenerationQueue() as unknown as SweepableQueue,
  ];

  // One cancellation request shares a Redis wait budget across all queues.
  // The shared connection can keep commands pending while reconnecting.
  const deadline = Date.now() + REDIS_TIMEOUT_MS;
  let removed = 0;

  for (const queue of queues) {
    try {
      const waitMs = deadline - Date.now();
      if (waitMs <= 0) break;
      const jobs = await withTimeout(queue.getJobs(REMOVABLE_STATES), waitMs);
      for (const job of jobs) {
        if (Date.now() >= deadline) break;
        if (job?.data?.auditRunId !== auditRunId) continue;
        const projectId =
          queue === graphIndexQueue && isTrustedJob(job) ? canceledProjectId ?? job.data.projectId : undefined;
        const ownerId = canceledProjectId ?? projectId;
        let pendingRemoval: Promise<unknown> | undefined;
        const cleanupFailed = (error: unknown) => {
          log.warn("[RunJobs] Could not leave the project at rest", {
            auditRunId,
            projectId,
            error: error instanceof Error ? error.message : String(error),
          });
        };
        const remove = async () => {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) return;
          pendingRemoval = job.remove();
          await withTimeout(pendingRemoval, remainingMs);
          pendingRemoval = undefined;
          removed += 1;
          if (projectId) await leaveIndexingAtRest(projectId).catch(cleanupFailed);
        };
        try {
          if (ownerId) await withProjectOwner(ownerId, () => undefined, remove);
          else await remove();
        } catch (error) {
          // A timeout only stops the HTTP wait. Register outside the old
          // ownership scope so a late success takes a fresh project lock.
          // A rejected removal leaves the job responsible for the step.
          if (projectId && pendingRemoval) {
            void Promise.resolve(pendingRemoval)
              .then(() => leaveIndexingAtRest(projectId), () => {})
              .catch(cleanupFailed);
          }
          // A job that won a race and became active is exactly the case we do
          // not want to force. Leave it — the start guard will refuse it.
          log.warn("[RunJobs] Could not remove queued job", {
            auditRunId,
            jobId: job.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      log.warn("[RunJobs] Queue sweep failed", {
        auditRunId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (removed > 0) {
    log.info("[RunJobs] Removed queued jobs for run", { auditRunId, removed });
  }

  return removed;
}

const QUEUE_PAGE_SIZE = 100;

class QueueSnapshotChangedError extends Error {
  constructor() {
    super("Queue changed during pending-job probe");
  }
}

// BullMQ applies the inclusive range separately to each state, then combines
// the results. Even a page larger than QUEUE_PAGE_SIZE can have a successor.
async function* trustedQueuedRunIds(verifySnapshot = false): AsyncGenerator<string> {
  for (const open of [getAuditQueue, getRepoCloneQueue, getGraphIndexQueue, getPromptGenerationQueue]) {
    try {
      const queue = open();
      let previousPage: (string | undefined)[] | undefined;
      for (let start = 0; ; start += QUEUE_PAGE_SIZE) {
        const jobs = await withTimeout<QueueJobLike<{ auditRunId?: string }>[]>(
          queue.getJobs([...REMOVABLE_STATES], start, start + QUEUE_PAGE_SIZE - 1),
          REDIS_TIMEOUT_MS
        );
        for (const job of jobs) {
          const id = job?.data?.auditRunId;
          if (typeof id === "string" && id.trim() && isTrustedJob(job)) yield id;
        }
        // A removal can shift an unread job behind our offset, even when
        // a simultaneous enqueue keeps the count unchanged. Recheck just
        // the preceding page's IDs after reading its successor. Short queues
        // need only the original, atomic getJobs call.
        if (previousPage) {
          const ids = await withTimeout(
            queue.getRanges([...REMOVABLE_STATES], start - QUEUE_PAGE_SIZE, start - 1),
            REDIS_TIMEOUT_MS
          ).catch(() => { throw new QueueSnapshotChangedError(); });
          if (ids.length !== previousPage.length || previousPage.some((id, i) => ids[i] !== id)) {
            throw new QueueSnapshotChangedError();
          }
        }
        if (jobs.length < QUEUE_PAGE_SIZE) break;
        if (verifySnapshot) previousPage = jobs.map((job) => job?.id);
      }
    } catch (error) {
      if (error instanceof QueueSnapshotChangedError) throw error;
      // Retain earlier pages. An unreadable queue cannot block the others.
      log.warn("[RunJobs] Pending-job probe failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** A single watchdog scan can compare every stale run against this snapshot. */
export async function listQueuedRunIds(): Promise<Set<string>> {
  const ids = new Set<string>();
  for await (const id of trustedQueuedRunIds(true)) ids.add(id);
  return ids;
}

export async function hasPendingJobForRun(auditRunId: string): Promise<boolean> {
  for await (const id of trustedQueuedRunIds()) {
    if (id === auditRunId) return true;
  }
  return false;
}
