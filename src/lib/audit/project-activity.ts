import { prisma } from "@/lib/prisma";
import { readAuditOneLockStrict } from "@/lib/audit/audit-one-lock";
import { RUN_SLOT_STATUSES } from "@/lib/audit/run-statuses";

/** Work that uses the project's checkout or graph index right now. */
export type ProjectActivity = { kind: "run" | "audit-one"; auditRunId: string };

/**
 * What else uses the project: a run that holds the project's run slot, or a
 * single-domain re-audit in progress. A re-audit re-scores a COMPLETED run, so
 * the run status alone does not show it; its Redis lock does.
 *
 * `ownAuditRunId` is the caller's run: neither that run nor a re-audit
 * reservation that names it counts. A re-audit that names no run always
 * counts, since nothing proves it belongs to the caller.
 *
 * A Redis error from the re-audit read is thrown: the caller decides, and
 * nobody can tell whether a re-audit runs.
 */
export async function readProjectActivity(
  projectId: string,
  options: { ownAuditRunId?: string; userId?: string } = {}
): Promise<ProjectActivity | null> {
  const { ownAuditRunId } = options;

  const run = await prisma.auditRun.findFirst({
    where: {
      projectId,
      ...(options.userId ? { project: { userId: options.userId, deletedAt: null } } : {}),
      deletedAt: null,
      status: { in: [...RUN_SLOT_STATUSES] },
      ...(ownAuditRunId ? { id: { not: ownAuditRunId } } : {}),
    },
    select: { id: true },
  });
  if (run) return { kind: "run", auditRunId: run.id };

  const auditOne = await readAuditOneLockStrict(projectId);
  if (auditOne.status === "auditing" && auditOne.runId !== ownAuditRunId) {
    return { kind: "audit-one", auditRunId: auditOne.runId ?? "" };
  }

  return null;
}
