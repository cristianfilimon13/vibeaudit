import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import { WRITE_CLOSED_STATUSES } from "@/lib/audit/run-statuses";

// Long phases (audit, refine, prompt-gen, reconcile) tick periodically so the
// watchdog can tell a still-working run from a wedged one. Default cadence suits
// the 30-min audit/refine window; callers on the shorter PREPARING window pass a
// tighter interval.
export const AUDIT_RUN_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;

export interface AuditRunHeartbeatOptions {
  /** Tick cadence in ms. Defaults to AUDIT_RUN_HEARTBEAT_INTERVAL_MS. */
  intervalMs?: number;
  /**
   * Monotonic progress reader (e.g. completed-domain count, reviewer
   * batches, prompt-gen progress). When provided, `lastProgressAt` only advances
   * on a tick where the value *increased* — so a process that is alive but wedged
   * keeps `lastProgressAt` frozen and the watchdog detects it as stale. When
   * absent, every tick counts as progress (legacy proof-of-life behavior).
   */
  getProgress?: () => number;
}

export interface AuditRunHeartbeatHandle {
  /** Stop ticking. Idempotent. */
  stop: () => void;
}

// The heartbeat distinguishes two clocks on audit_runs:
//   - updatedAt      → bumped every tick = "the process is alive"
//   - lastProgressAt → bumped only on observable progress = "the run is advancing"
// The watchdog reads lastProgressAt for progress-tracked phases, so a hung call
// that keeps updatedAt fresh does not mask a stalled run.
//
// Both clocks are written unless the run is canceled or failed: such a run is
// terminal, and a heartbeat still ticking in its worker must not touch it. A
// COMPLETED run stays writable: a single-domain re-audit or a refinement re-run
// re-scores it, and its fresh `updatedAt` keeps the clone sweep away from the
// checkout the re-score reads.
//
// Handle-based variant for callers whose work has early-exit branches (e.g. the
// audit phase loop, which `return`s on cap-exceeded / BYOK-rejected): start the
// heartbeat, run the work in a try, and `stop()` it in finally so every exit path
// — return, throw, normal completion — tears the ticker down.
export async function startAuditRunHeartbeat(
  auditRunId: string,
  opts: AuditRunHeartbeatOptions = {}
): Promise<AuditRunHeartbeatHandle> {
  const intervalMs = opts.intervalMs ?? AUDIT_RUN_HEARTBEAT_INTERVAL_MS;
  const getProgress = opts.getProgress;
  let lastProgress = getProgress?.() ?? 0;

  // Seed both clocks so a freshly-entered phase never reads as stale before its
  // first tick (e.g. immediately after a phase transition).
  await prisma.auditRun.updateMany({
    where: writableRun(auditRunId),
    data: { updatedAt: new Date(), lastProgressAt: new Date() },
  });

  const interval = setInterval(() => {
    const now = new Date();
    const data: { updatedAt: Date; lastProgressAt?: Date } = { updatedAt: now };

    if (getProgress) {
      const current = getProgress();
      if (current > lastProgress) {
        lastProgress = current;
        data.lastProgressAt = now;
      }
    } else {
      // No progress signal available → liveness is all we have; treat it as progress.
      data.lastProgressAt = now;
    }

    void prisma.auditRun
      .updateMany({ where: writableRun(auditRunId), data })
      .catch((error) => {
        log.warn("[RunHeartbeat] Heartbeat failed", {
          auditRunId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }, intervalMs);

  return { stop: () => clearInterval(interval) };
}

function writableRun(auditRunId: string) {
  return { id: auditRunId, status: { notIn: [...WRITE_CLOSED_STATUSES] } };
}

// Scoped variant: seed the clocks, run `operation`, tear the ticker down. Use this
// when the wrapped work is a single expression with no early-return branches.
export async function withAuditRunHeartbeat<T>(
  auditRunId: string,
  operation: () => Promise<T>,
  opts: AuditRunHeartbeatOptions = {}
): Promise<T> {
  const heartbeat = await startAuditRunHeartbeat(auditRunId, opts);
  try {
    return await operation();
  } finally {
    heartbeat.stop();
  }
}
