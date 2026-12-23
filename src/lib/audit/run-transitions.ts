import type { AuditRunStatus, Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import type { PublicFailureText } from "./failure-text";
import { RUN_TRANSITIONS, TERMINAL_AUDIT_STATUSES } from "./run-statuses";

interface WorkerContext {
  worker: string;
}

type RunUpdate = Omit<Prisma.AuditRunUpdateManyMutationInput, "errorMessage"> & {
  errorMessage?: PublicFailureText | null;
};

// Authoritative, table-driven status transition. Performs a conditional
// `updateMany where status IN RUN_TRANSITIONS[to]` and reports whether the edge
// was applied. It fails closed: a `false` return means the transition
// was rejected (illegal edge, or a lost race against a concurrent writer) and the
// caller MUST treat it as such — never continue as if it succeeded.
//
// This subsumes and generalizes `updateAuditRunIfActive` for status writes: that
// helper only knew "not terminal", whereas this enforces the exact legal source
// set per target. `updateAuditRunIfActive` stays as a shim for non-status data
// writes (heartbeats); `updateAuditRunCanonicalFields` is untouched (it is a
// derived-field write on an already-COMPLETED run, not a transition).
//
// `data` carries any extra fields to write alongside the status (e.g. canceledAt);
// `status: to` is applied last so it can never be overridden by a stray caller field.
export async function transitionRun(
  auditRunId: string,
  to: AuditRunStatus,
  ctx: WorkerContext & { guard?: Prisma.AuditRunWhereInput },
  data?: RunUpdate,
  client: Pick<Prisma.TransactionClient, "auditRun"> = prisma
): Promise<boolean> {
  const validFrom = RUN_TRANSITIONS[to];
  const result = await client.auditRun.updateMany({
    where: {
      id: auditRunId,
      status: { in: [...validFrom] },
      // A stale scan may have observed an earlier legal phase. Additional
      // preconditions narrow the transition, never replace its legal edges.
      ...(ctx.guard && { AND: ctx.guard }),
    },
    data: { ...data, status: to },
  });
  if (result.count === 0) {
    const current = await client.auditRun.findUnique({
      where: { id: auditRunId },
      select: { status: true },
    });
    log.warn(`[${ctx.worker}] Rejected run transition — illegal edge or lost race`, {
      auditRunId,
      to,
      validFrom: [...validFrom],
      currentStatus: current?.status ?? null,
    });
    return false;
  }
  return true;
}

// Statuses that must never be overwritten by a post-processing canonical-field
// write. COMPLETED is intentionally absent (a scoped rescan re-scores an already
// completed run), but a concurrent cancel/fail still wins.
const UNCLOBBERABLE_STATUSES = [
  "CANCELED",
  "FAILED",
] as const satisfies readonly AuditRunStatus[];

// Conditional AuditRun.status write that refuses to overwrite a terminal state
// (CANCELED, COMPLETED, FAILED). Returns true when the update applied; false
// when the row was already terminal and the worker should skip its next step.
//
// DEPRECATED for status transitions: use `transitionRun` instead, which
// enforces the exact legal source set per target rather than the coarse
// "not terminal" guard. The status-writing call sites use
// `transitionRun`; this helper is retained only as a shim for
// non-status `data` writes (heartbeat field updates).
export async function updateAuditRunIfActive(
  auditRunId: string,
  data: RunUpdate,
  ctx: WorkerContext
): Promise<boolean> {
  const result = await prisma.auditRun.updateMany({
    where: {
      id: auditRunId,
      status: { notIn: [...TERMINAL_AUDIT_STATUSES] },
    },
    data,
  });
  if (result.count === 0) {
    log.info(`[${ctx.worker}] Skipped AuditRun status write — already terminal`, {
      auditRunId,
      attempted: (data as { status?: string }).status,
    });
    return false;
  }
  return true;
}

// Like updateAuditRunIfActive, but for canonical *derived* fields (overall grade,
// cleanup effort, gradingModel) that must also land on an already-COMPLETED run —
// e.g. a single-domain rescan re-scores the run after it is COMPLETED. Permits
// active + COMPLETED rows, but still refuses CANCELED / FAILED so a concurrent
// cancel or failure is never silently clobbered back to COMPLETED.
export async function updateAuditRunCanonicalFields(
  auditRunId: string,
  data: RunUpdate,
  ctx: WorkerContext
): Promise<boolean> {
  const result = await prisma.auditRun.updateMany({
    where: {
      id: auditRunId,
      status: { notIn: [...UNCLOBBERABLE_STATUSES] },
    },
    data,
  });
  if (result.count === 0) {
    log.info(`[${ctx.worker}] Skipped AuditRun canonical write — already canceled/failed`, {
      auditRunId,
    });
    return false;
  }
  return true;
}
