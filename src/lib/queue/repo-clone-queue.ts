import { REDIS_TIMEOUT_MS, withTimeout } from "@/lib/with-timeout";
import { Queue } from "bullmq";
import { getRedisConnection } from "./client";
import { enqueueProjectJob } from "./signing";

export interface RepoCloneJobData {
  projectId: string;
  auditRunId?: string;
}

let repoCloneQueue: Queue<RepoCloneJobData> | null = null;

export function getRepoCloneQueue(): Queue<RepoCloneJobData> {
  if (!repoCloneQueue) {
    repoCloneQueue = new Queue<RepoCloneJobData>("repo-clone", {
      connection: getRedisConnection(),
      defaultJobOptions: {
        attempts: 2,
        backoff: {
          type: "exponential",
          delay: 5000,
        },
        removeOnComplete: { count: 100 },
        // Keep dead-lettered jobs for inspection (DLQ depth)
        removeOnFail: { count: 200 },
      },
    });
  }
  return repoCloneQueue;
}

// A manual clone holds one BullMQ dedup key per project while its job waits or
// runs. Only manual clones use it: a run's clone job must always be queued, or
// the run would wait for the watchdog. No fixed jobId: with removeOnComplete, a
// kept finished job would block every later clone of the project.
export function manualCloneDedupId(projectId: string): string {
  return `manual-clone:${projectId}`;
}

export async function enqueueManualClone(projectId: string): Promise<void> {
  await enqueueProjectJob(
    getRepoCloneQueue(),
    "clone",
    { projectId },
    { deduplication: { id: manualCloneDedupId(projectId) } }
  );
}

export async function isManualCloneHeld(projectId: string): Promise<boolean> {
  return Boolean(
    await withTimeout(getRepoCloneQueue().getDeduplicationJobId(manualCloneDedupId(projectId)), REDIS_TIMEOUT_MS)
  );
}
