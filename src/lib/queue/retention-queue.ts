import { Queue } from "bullmq";

import { RETENTION_INTERVAL_MS } from "@/lib/watchdog-constants";

import { getRedisConnection } from "./client";
import { signJobData } from "./signing";

export interface RetentionSweepJobData {
  sweep: true;
}

let retentionQueue: Queue<RetentionSweepJobData> | null = null;

export function getRetentionQueue(): Queue<RetentionSweepJobData> {
  if (!retentionQueue) {
    retentionQueue = new Queue<RetentionSweepJobData>("retention", {
      connection: getRedisConnection(),
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 50 },
      },
    });
  }
  return retentionQueue;
}

export async function addRetentionJob(): Promise<void> {
  const queue = getRetentionQueue();

  await queue.upsertJobScheduler(
    "retention-sweep",
    { every: RETENTION_INTERVAL_MS },
    {
      name: "sweep",
      data: signJobData(queue.name, "sweep", { sweep: true as const }),
    }
  );
}
