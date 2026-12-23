import { log } from "@/lib/logger";

type ClosableWorker = { close(force?: boolean): Promise<void> };

/**
 * The signals that stop the worker. SIGHUP comes when the terminal closes:
 * Node's default action for it ends the process without running the `exit`
 * listeners, so the hook that kills the live CLI process groups would not run.
 */
export const WORKER_SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * On each stop signal: close every worker with force, then exit. The exit runs
 * the `exit` hook of `src/lib/audit/cli-process.ts`, which kills the CLIs.
 */
export function installWorkerShutdown(
  workers: ClosableWorker[],
  exit: (code: number) => void = (code) => process.exit(code)
): void {
  for (const signal of WORKER_SHUTDOWN_SIGNALS) {
    process.on(signal, async () => {
      log.info(`[Worker] ${signal} received, shutting down...`);
      await shutdownWorkers(workers);
      exit(0);
    });
  }
}

/**
 * Closes every BullMQ worker on a stop signal.
 *
 * `close(true)` does not wait for the active jobs: a CLI audit job can run for
 * an hour, and the process exit (where the live CLI process groups are killed)
 * must not wait for it. The watchdog puts the interrupted run back on its
 * queue. One worker that fails to close does not hold the others open.
 */
export async function shutdownWorkers(workers: ClosableWorker[]): Promise<void> {
  // The async wrapper turns a close() that throws synchronously into a rejection.
  const results = await Promise.allSettled(
    workers.map(async (worker) => worker.close(true))
  );

  results.forEach((result, index) => {
    if (result.status === "rejected") {
      log.error("[Worker] a worker failed to close", {
        index,
        error:
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason),
      });
    }
  });
}
