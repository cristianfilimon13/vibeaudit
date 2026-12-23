import type { AuditRunStatus } from "@/generated/prisma";
import { getAuditQueue } from "@/lib/queue/audit-queue";
import { getRepoCloneQueue } from "@/lib/queue/repo-clone-queue";
import { getGraphIndexQueue } from "@/lib/queue/graph-index-queue";
import { getPromptGenerationQueue } from "@/lib/queue/prompt-generation-queue";
import { enqueueSigned } from "@/lib/queue/signing";

/**
 * The run statuses that map to a concrete queue handoff at launch / recovery
 * time. Each PREPARING_* phase routes to its provisioning queue; PENDING routes
 * to the audit worker itself.
 */
export type LaunchPhaseStatus = Extract<
  AuditRunStatus,
  "PREPARING_CLONE" | "PREPARING_INDEX" | "PREPARING_PROMPTS" | "PENDING"
>;

/**
 * Enqueue a run onto the queue for its current phase. Single source of truth —
 * previously duplicated in `POST /api/projects` and `POST /api/projects/[id]/runs`.
 */
export async function enqueueForPhase(
  status: LaunchPhaseStatus,
  projectId: string,
  auditRunId: string,
  requestId?: string
): Promise<void> {
  if (status === "PREPARING_CLONE") {
    await enqueueSigned(getRepoCloneQueue(), "clone", { projectId, auditRunId });
    return;
  }
  if (status === "PREPARING_INDEX") {
    await enqueueSigned(getGraphIndexQueue(), "graph-index", {
      projectId,
      auditRunId,
      triggeredBy: "post-clone",
    });
    return;
  }
  if (status === "PREPARING_PROMPTS") {
    await enqueueSigned(getPromptGenerationQueue(), "generate-prompts", {
      projectId,
      auditRunId,
    });
    return;
  }
  // PENDING → audit worker. requestId bridges the web→worker correlation; the
  // earlier provisioning phases (clone/index/prompts) carry only auditRunId,
  // which the worker re-establishes for those jobs' own log context.
  await enqueueSigned(
    getAuditQueue(),
    `audit-${auditRunId}`,
    { auditRunId, requestId },
    { jobId: auditRunId }
  );
}
