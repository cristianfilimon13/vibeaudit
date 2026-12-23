import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import { isTerminalStatus } from "./run-statuses";

/**
 * How often the runner asks Postgres whether its run is still wanted.
 *
 * A cancel is a user action, so the acceptable lag is human-scale: 15s bounds
 * the wasted spend at roughly one partial engine turn. Polling is deliberate
 * over Redis pub/sub — the DB is already the single source of truth for run
 * status, and a second channel would need its own failure story.
 */
export const CANCELLATION_POLL_MS = 15_000;

export interface RunCancellationWatcher {
  /** Aborts as soon as the run reaches any terminal state. */
  signal: AbortSignal;
  /** Tears the poller down. Safe to call more than once. */
  stop: () => void;
}

/**
 * Watch a run for cancellation and expose it as an AbortSignal.
 *
 * Without this watcher nothing carries a cancel into a running audit: the cancel route
 * writes `CANCELED` to Postgres, but `runAudit` reads the status only at job
 * start. On 2026-08-20 a production run kept auditing for 2h10m and $65.88 after
 * the user pressed stop, held the `concurrency: 1` audit worker the whole time (so
 * the replacement run could not start), and then discarded all 16 domain results
 * because the run was terminal by the time it tried to move to PARSING.
 *
 * Fails open on purpose: a query error leaves the signal untouched and retries
 * on the next tick. Reading a DB blip as "canceled" would kill healthy audits,
 * which is a worse failure than a cancel that lands one tick late.
 */
export async function watchRunCancellation(
  auditRunId: string,
  options?: { pollMs?: number }
): Promise<RunCancellationWatcher> {
  const pollMs = options?.pollMs ?? CANCELLATION_POLL_MS;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;

  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const check = async () => {
    if (controller.signal.aborted) return;
    try {
      const run = await prisma.auditRun.findUnique({
        where: { id: auditRunId },
        select: { status: true },
      });
      // A missing row is not a cancel — a deleted run is handled by the write
      // guards downstream, and aborting here would be guessing.
      if (!run || !isTerminalStatus(run.status)) return;

      log.warn("[RunCancellation] Run went terminal — aborting in-flight work", {
        auditRunId,
        status: run.status,
      });
      stop();
      controller.abort();
    } catch (error) {
      log.warn("[RunCancellation] Status poll failed — keeping the run alive", {
        auditRunId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  // Check once up front so a run canceled while it sat in the queue never starts
  // its first engine call.
  await check();

  if (!controller.signal.aborted) {
    timer = setInterval(() => void check(), pollMs);
    // Never hold the process open just to watch a run.
    timer.unref?.();
  }

  return { signal: controller.signal, stop };
}
