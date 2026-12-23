/**
 * Approve a compiled DRAFT as it is.
 *
 * DRAFT → APPROVED and the project's current APPROVED → SUPERSEDED, in ONE
 * transaction, without deviations. Used by the compile CLI (`--approve`);
 * it takes no edits. The DRAFT transition
 * is conditional on `status = DRAFT` (`updateMany` + count check), so two
 * concurrent approvals cannot both win: the loser rolls back, supersede
 * included, and gets `ChecklistApprovalConflictError`.
 */
import { prisma } from "@/lib/prisma";

export class ChecklistApprovalConflictError extends Error {
  constructor(readonly versionId: string, reason: string) {
    super(`Checklist version ${versionId} cannot be approved: ${reason}`);
    this.name = "ChecklistApprovalConflictError";
  }
}

export async function approveDraftUnedited(versionId: string, userId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const version = await tx.checklistVersion.findFirst({
      where: { id: versionId, deletedAt: null },
      select: { projectId: true, status: true, compileSummary: true },
    });
    if (!version) throw new ChecklistApprovalConflictError(versionId, "not found");
    if (version.status !== "DRAFT") throw new ChecklistApprovalConflictError(versionId, `status is ${version.status}`);
    if (version.compileSummary === null) {
      throw new ChecklistApprovalConflictError(versionId, "the compile has not finished (no compileSummary)");
    }

    // Supersede first: the partial unique index allows one live APPROVED per project.
    await tx.checklistVersion.updateMany({
      where: { projectId: version.projectId, status: "APPROVED", deletedAt: null, id: { not: versionId } },
      data: { status: "SUPERSEDED" },
    });
    const approved = await tx.checklistVersion.updateMany({
      where: { id: versionId, status: "DRAFT", deletedAt: null },
      data: { status: "APPROVED", approvedAt: new Date(), approvedByUserId: userId },
    });
    if (approved.count !== 1) {
      throw new ChecklistApprovalConflictError(versionId, "it is no longer a DRAFT");
    }
  });
}
