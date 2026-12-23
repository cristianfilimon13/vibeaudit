import { NextRequest } from "next/server";
import { FindingStatus } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  parseBody,
  success,
  unauthorized,
  notFound,
  badRequest,
  serverError,
} from "@/lib/api/helpers";
import { findingUpdateSchema } from "@/lib/schemas/finding";
import { log } from "@/lib/logger";

type RouteContext = { params: Promise<{ id: string }> };

export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id } = await context.params;

    const findingWhere = {
      id,
      deletedAt: null, // Soft-deleted findings are not mutable (404)
      auditResult: {
        deletedAt: null,
        auditRun: {
          deletedAt: null,
          // Block access under a soft-deleted project too.
          project: { userId: session.user.id, deletedAt: null },
        },
      },
    };
    const finding = await prisma.finding.findFirst({
      where: findingWhere,
      include: {
        auditResult: {
          include: {
            auditRun: { select: { projectId: true } },
          },
        },
      },
    });
    if (!finding) return notFound("Finding");

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = findingUpdateSchema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    if (finding.status === FindingStatus.FIXED) {
      return badRequest("Fixed findings are locked");
    }

    const { status } = parsed.data;
    const projectId = finding.auditResult.auditRun.projectId;
    const acceptedRiskId = status === "ACCEPTED_RISK" ? parsed.data.acceptedRiskId ?? null : null;
    const resultOfWrite = await prisma.$transaction(async (tx) => {
      // Read the current mark under lock. A concurrent edit may have finished
      // since authorization, or while we were waiting to acquire the row.
      const [current] = await tx.$queryRaw<Pick<typeof finding, "status" | "acceptedRiskId">[]>`
        SELECT status, "acceptedRiskId" FROM findings
        WHERE id = ${id} AND "deletedAt" IS NULL FOR UPDATE
      `;
      if (!current) return { error: notFound("Finding") };

      if (acceptedRiskId) {
        // Hold the risk through the update. Evaluate the clock only after both
        // locks, so waiting for a writer cannot make a stale risk eligible.
        await tx.$queryRaw`
          SELECT id FROM accepted_risks
          WHERE id = ${acceptedRiskId} AND "projectId" = ${projectId}
            AND "deletedAt" IS NULL FOR SHARE
        `;
        const risk = await tx.acceptedRisk.findFirst({
          where: { id: acceptedRiskId, projectId, deletedAt: null },
          select: { expiresAt: true },
        });
        if (!risk) return { error: badRequest("AcceptedRisk not found in this project") };
        if (risk.expiresAt !== null && risk.expiresAt <= new Date()) {
          return { error: badRequest("This accepted risk has expired. Create a new one.") };
        }
      }

      const changedMark = current.status !== status || current.acceptedRiskId !== acceptedRiskId;
      const update = await tx.finding.updateMany({
        where: { ...findingWhere, status: { not: FindingStatus.FIXED } },
        data: {
          status,
          acceptedRiskId,
          ...(changedMark && { markMovedFromId: null }),
          resolvedAt: status === "RESOLVED" ? new Date() : null,
        },
      });
      if (update.count === 0) {
        const live = await tx.finding.findFirst({ where: findingWhere, select: { id: true } });
        return { error: live ? badRequest("Fixed findings are locked") : notFound("Finding") };
      }

      // Read the response before COMMIT releases the finding to another writer.
      const updated = await tx.finding.findFirst({
        where: findingWhere,
        include: { acceptedRisk: { select: { arId: true, title: true } } },
      });
      return updated ? { updated } : { error: notFound("Finding") };
    });
    if (resultOfWrite.error) return resultOfWrite.error;

    log.info("[Findings] Status updated", {
      findingId: id,
      status,
      userId: session.user.id,
    });

    return success(resultOfWrite.updated);
  } catch (error) {
    return serverError(error, "PATCH /api/findings/[id]");
  }
}
