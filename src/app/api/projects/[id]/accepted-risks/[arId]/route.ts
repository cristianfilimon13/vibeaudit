import { NextRequest } from "next/server";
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
import { acceptedRiskUpdateSchema } from "@/lib/schemas/accepted-risk";
import { log } from "@/lib/logger";

type RouteContext = { params: Promise<{ id: string; arId: string }> };

export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId, arId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
    });
    if (!project) return notFound("Project");

    const risk = await prisma.acceptedRisk.findFirst({
      where: { projectId, arId, deletedAt: null },
    });
    if (!risk) return notFound("AcceptedRisk");

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = acceptedRiskUpdateSchema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const updated = await prisma.acceptedRisk.update({
      where: { id: risk.id },
      data: {
        ...(parsed.data.title !== undefined && { title: parsed.data.title }),
        ...(parsed.data.description !== undefined && {
          description: parsed.data.description,
        }),
        ...(parsed.data.domains !== undefined && { domains: parsed.data.domains }),
        ...(parsed.data.expiresAt !== undefined && {
          expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null,
        }),
        updatedAt: new Date(),
      },
    });

    log.info("[AcceptedRisks] Updated", {
      userId: session.user.id,
      projectId,
      arId,
    });

    return success(updated);
  } catch (error) {
    return serverError(error, "PATCH /api/projects/[id]/accepted-risks/[arId]");
  }
}

export async function DELETE(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId, arId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
    });
    if (!project) return notFound("Project");

    const risk = await prisma.acceptedRisk.findFirst({
      where: { projectId, arId, deletedAt: null },
    });
    if (!risk) return notFound("AcceptedRisk");

    // Clear linked findings back to OPEN (same as expiry behavior)
    await prisma.finding.updateMany({
      where: { acceptedRiskId: risk.id, status: "ACCEPTED_RISK", deletedAt: null },
      data: { status: "OPEN", acceptedRiskId: null, markMovedFromId: null },
    });

    await prisma.acceptedRisk.update({
      where: { id: risk.id },
      data: { deletedAt: new Date() },
    });

    log.info("[AcceptedRisks] Deleted", {
      userId: session.user.id,
      projectId,
      arId,
    });

    return success({ deleted: true });
  } catch (error) {
    return serverError(error, "DELETE /api/projects/[id]/accepted-risks/[arId]");
  }
}
