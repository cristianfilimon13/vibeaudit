import { Queue } from "bullmq";
import { getRedisConnection } from "./client";

export interface GraphIndexJobData {
  projectId: string;
  auditRunId?: string;
  triggeredBy: "post-clone" | "manual-retry";
  graphIndexRunId?: string;
}

let graphIndexQueue: Queue<GraphIndexJobData> | null = null;

export function getGraphIndexQueue(): Queue<GraphIndexJobData> {
  if (!graphIndexQueue) {
    graphIndexQueue = new Queue<GraphIndexJobData>("graph-index", {
      connection: getRedisConnection(),
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: { count: 100 },
        // Keep dead-lettered jobs for inspection (DLQ depth)
        removeOnFail: { count: 200 },
      },
    });
  }
  return graphIndexQueue;
}
