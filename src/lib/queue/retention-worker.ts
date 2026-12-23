import { Worker, type Job } from "bullmq";

import { log } from "@/lib/logger";
import { runRetentionSweeps } from "@/lib/retention";

import { getRedisConnection } from "./client";
import { readSignedJobData } from "./signing";
import { addRetentionJob, type RetentionSweepJobData } from "./retention-queue";

const RETENTION_REGISTER_MAX_ATTEMPTS = 5;
const RETENTION_REGISTER_RETRY_BASE_DELAY_MS = 5_000;

interface RegisterRetentionJobOptions {
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  addJob?: () => Promise<void>;
}

export async function processRetentionJob(
  job?: Job<RetentionSweepJobData>
): Promise<void> {
  if (job) {
    readSignedJobData(job, "RetentionWorker");
  }

  log.info("[RetentionWorker] Sweep started");
  await runRetentionSweeps();
}

export async function registerRetentionJobWithRetry({
  maxAttempts = RETENTION_REGISTER_MAX_ATTEMPTS,
  retryBaseDelayMs = RETENTION_REGISTER_RETRY_BASE_DELAY_MS,
  addJob = addRetentionJob,
}: RegisterRetentionJobOptions = {}): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await addJob();
      log.info("[RetentionWorker] Repeating sweep job registered", { attempt });
      return;
    } catch (error) {
      log.error("[RetentionWorker] Failed to register repeating job", {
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

let worker: Worker<RetentionSweepJobData> | null = null;

export function startRetentionWorker(): Worker<RetentionSweepJobData> {
  if (worker) return worker;

  void registerRetentionJobWithRetry().catch((error) => {
    log.error("[RetentionWorker] Giving up — retention disabled", {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
  });

  worker = new Worker<RetentionSweepJobData>("retention", processRetentionJob, {
    connection: getRedisConnection(),
    concurrency: 1,
  });

  worker.on("completed", (job) => {
    log.info("[RetentionWorker] Job completed", { jobId: job.id });
  });

  worker.on("failed", (job, error) => {
    log.error("[RetentionWorker] Job failed", {
      jobId: job?.id,
      error: error.message,
    });
  });

  return worker;
}

export async function stopRetentionWorker(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
}
