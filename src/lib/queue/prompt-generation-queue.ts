import { Queue } from "bullmq";
import { getRedisConnection } from "./client";

export interface PromptGenerationJobData {
  projectId: string;
  engine?: string | null;
  auditRunId?: string;
}

let promptGenerationQueue: Queue<PromptGenerationJobData> | null = null;

export function getPromptGenerationQueue(): Queue<PromptGenerationJobData> {
  if (!promptGenerationQueue) {
    promptGenerationQueue = new Queue<PromptGenerationJobData>(
      "prompt-generation",
      {
        connection: getRedisConnection(),
        defaultJobOptions: {
          attempts: 1,
          backoff: {
            type: "exponential",
            delay: 5000,
          },
          removeOnComplete: { count: 100 },
          // Keep dead-lettered jobs for inspection (DLQ depth)
          removeOnFail: { count: 200 },
        },
      }
    );
  }
  return promptGenerationQueue;
}
