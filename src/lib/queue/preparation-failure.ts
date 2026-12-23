import type { AuditRunFailedPhase, Prisma, Project } from "@/generated/prisma";
import type { PublicFailureText } from "@/lib/audit/failure-text";
import { transitionRun } from "@/lib/audit/run-transitions";
import { log } from "@/lib/logger";
import { sendAutoStartFailedEmail } from "@/lib/notifications/send-auto-start-failed-email";
import type { AutoStartFailedReason } from "@/lib/notifications/templates/auto-start-failed";
import { prisma } from "@/lib/prisma";
import { projectOwner } from "./project-work";
import { FailureWriteError } from "./dead-letter";

// Older auto-start jobs had no run yet. A later manual clone can also arrive
// without a run id on a project that still has its original auto-start flag.
export const PRIOR_RUN = { where: { deletedAt: null }, take: 1, select: { id: true } };

interface PreparationFailure {
  project: Pick<Project, "id" | "name" | "userId">;
  auditRunId?: string;
  legacyAutoStart: boolean;
  worker: string;
  failedPhase: AuditRunFailedPhase;
  reason: AutoStartFailedReason;
  errorMessage: PublicFailureText;
  writeStep?: (tx: Prisma.TransactionClient) => Promise<boolean>;
  afterTransition?: (accepted: boolean) => Promise<void>;
}

async function notifyFirstRunFailure(input: PreparationFailure) {
  const { project, auditRunId, legacyAutoStart, worker, reason, errorMessage } = input;
  try {
    if (auditRunId) {
      const run = await prisma.auditRun.findUnique({
        where: { id: auditRunId, projectId: project.id, deletedAt: null },
        select: { triggeredBy: true },
      });
      if (run?.triggeredBy !== "auto_first_run") return;
    } else if (!legacyAutoStart) return;
    await sendAutoStartFailedEmail({
      userId: project.userId,
      projectId: project.id,
      projectName: project.name,
      reason,
      errorMessage,
    });
  } catch (error) {
    log.warn(`[${worker}] auto-start failure email send failed`, {
      projectId: project.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * A cancellation that wins the run transition owns the outcome. Otherwise
 * record the run and the unfinished step together. A failed handoff has no
 * unfinished step to write: the preceding worker's result stays committed.
 */
export async function recordPreparationFailure(input: PreparationFailure): Promise<boolean> {
  const { auditRunId, worker, failedPhase, errorMessage, writeStep } = input;
  const db = projectOwner(input.project.id).db;
  const write = () => db.$transaction(async (tx) => {
    if (auditRunId) {
      const accepted = await transitionRun(auditRunId, "FAILED", { worker }, {
        failedPhase,
        errorMessage,
        completedAt: new Date(),
      }, tx);
      if (!accepted) return "refused";
    }
    if (writeStep && !(await writeStep(tx))) return "deleted";
    return "failed";
  });
  // A rolled-back failure can be retried only by this session, before it
  // releases the checkout. A later failed listener may have a new owner.
  const outcome = await write().catch(async (cause) => {
    log.warn("preparation_failure_retry", { worker, projectId: input.project.id, error: String(cause) });
    projectOwner(input.project.id);
    return write().catch((second) => {
      throw new FailureWriteError(second);
    });
  });
  await input.afterTransition?.(outcome !== "refused");
  if (outcome === "failed") await notifyFirstRunFailure(input);
  return outcome !== "refused";
}
