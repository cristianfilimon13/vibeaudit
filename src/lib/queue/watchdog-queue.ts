import { Queue } from "bullmq";
import { WATCHDOG_SCAN_INTERVAL_MS } from "@/lib/watchdog-constants";
import { getRedisConnection } from "./client";
import { signJobData } from "./signing";

export interface WatchdogScanJobData {
  scan: true;
}

let watchdogQueue: Queue<WatchdogScanJobData> | null = null;

export function getWatchdogQueue(): Queue<WatchdogScanJobData> {
  if (!watchdogQueue) {
    watchdogQueue = new Queue<WatchdogScanJobData>("watchdog", {
      connection: getRedisConnection(),
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 50 },
      },
    });
  }
  return watchdogQueue;
}

export async function addWatchdogScanJob(): Promise<void> {
  const queue = getWatchdogQueue();

  await queue.upsertJobScheduler(
    "watchdog-scan",
    { every: WATCHDOG_SCAN_INTERVAL_MS },
    {
      name: "scan",
      data: signJobData(queue.name, "scan", { scan: true as const }),
    }
  );
}
