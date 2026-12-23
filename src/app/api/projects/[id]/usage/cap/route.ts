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
import { projectCapUpdateSchema } from "@/lib/schemas/project-cap";
import { log } from "@/lib/logger";

type RouteContext = { params: Promise<{ id: string }> };

export async function PUT(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
      select: { id: true },
    });
    if (!project) return notFound("Project");

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = projectCapUpdateSchema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const updated = await prisma.project.update({
      where: { id: projectId },
      data: {
        monthlyUsdCap: parsed.data.monthlyUsdCap,
        capAlertThreshold: parsed.data.capAlertThreshold,
      },
      select: {
        id: true,
        monthlyUsdCap: true,
        capAlertThreshold: true,
      },
    });

    log.info("[ProjectCap] Updated", {
      action: "update",
      entity: "projectCap",
      userId: session.user.id,
      projectId,
      monthlyUsdCap: parsed.data.monthlyUsdCap,
      capAlertThreshold: parsed.data.capAlertThreshold,
    });

    const monthlyUsdCap =
      updated.monthlyUsdCap === null
        ? null
        : Number(updated.monthlyUsdCap.toFixed(2));

    return success({
      monthlyUsdCap,
      capAlertThreshold: updated.capAlertThreshold,
    });
  } catch (error) {
    return serverError(error, "PUT /api/projects/[id]/usage/cap");
  }
}
