import { AsyncLocalStorage } from "node:async_hooks";
import { DelayedError, type Job } from "bullmq";
import { readProjectActivity } from "@/lib/audit/project-activity";
import { log } from "@/lib/logger";
import { acquireProjectLock, type ProjectLockHandle } from "./project-lock";

type Owner = ProjectLockHandle & { held: true };
const current = new AsyncLocalStorage<{ projectId: string; lock: Owner }>();

// Nested steps (graph freshness and cancellation cleanup) share the worker's
// session. A cleanup outside a worker must acquire its own, never borrow a
// different project's session or write through the general Prisma pool.
export function projectOwner(projectId: string): Owner {
  const scope = current.getStore();
  if (!scope || scope.projectId !== projectId) throw new Error("Project lock required");
  scope.lock.signal.throwIfAborted();
  return scope.lock;
}

export async function withProjectOwner<T>(
  projectId: string,
  busy: () => T | Promise<T>,
  work: (owner: Owner) => Promise<T>
): Promise<T> {
  if (current.getStore()) return work(projectOwner(projectId));
  const lock = await acquireProjectLock(projectId);
  try {
    if (!lock.held) return await busy();
    lock.signal.throwIfAborted();
    return await current.run({ projectId, lock }, () => work(lock));
  } finally {
    await lock.release();
  }
}

export const PROJECT_LOCK_DEFER_MS = 30_000;

// Let withProjectOwner close both locks before waiting on BullMQ.
export class DeferProjectJob extends Error {}

async function deferJob(job: Job, token?: string): Promise<never> {
  await job.moveToDelayed(Date.now() + PROJECT_LOCK_DEFER_MS, token);
  throw new DelayedError();
}

export async function processProjectJob(
  job: Job,
  token: string | undefined,
  projectId: string,
  activity: { ownAuditRunId?: string } | null,
  work: (owner: Owner) => Promise<void>
): Promise<void> {
  let entered = false;
  let ownerSignal: AbortSignal | undefined;
  let reason = "lock_busy";
  try {
    await withProjectOwner(projectId, () => undefined, async (owner) => {
      ownerSignal = owner.signal;
      if (activity) {
        const other = await readProjectActivity(projectId, activity);
        if (other) {
          reason = other.kind;
          return;
        }
      }
      owner.signal.throwIfAborted();
      entered = true;
      await work(owner);
      owner.signal.throwIfAborted();
    });
    if (entered) return;
  } catch (error) {
    // A lost backend cannot record failure. Redeliver under a new owner,
    // which recovers abandoned badges/inline indexes before entering work.
    if (error instanceof DeferProjectJob || ownerSignal?.aborted) return deferJob(job, token);
    if (entered) throw error;
    // An unavailable lock/Redis is not a failed attempt. In particular, a
    // manual graph retry has only one attempt and already has a pending row.
    reason = "activity_unknown";
    log.warn("project_lock_unavailable", { projectId, error: String(error) });
  }
  log.info("project_lock_deferred", { projectId, queue: job.queueName, reason });
  return deferJob(job, token);
}
