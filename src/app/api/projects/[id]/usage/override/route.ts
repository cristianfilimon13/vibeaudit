import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  getAuthSession,
  parseBody,
  success,
  unauthorized,
  notFound,
  badRequest,
  forbidden,
  serverError,
} from "@/lib/api/helpers";
import { superAdminOverrideSchema } from "@/lib/schemas/project-cap";
import { getCurrentCycleEnd } from "@/lib/usage/enforce";
import { Prisma } from "@/generated/prisma";
import { log } from "@/lib/logger";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();
    if (!session.user.isSuperAdmin) return forbidden("Super-admin required");

    const { id: projectId } = await context.params;

    // Super-admin can grant override on any project — skip ownership check intentionally.
    const project = await prisma.project.findFirst({
      where: { id: projectId, deletedAt: null },
      select: {
        id: true,
        createdAt: true,
        capOverrideUsd: true,
        capOverrideExpiresAt: true,
      },
    });
    if (!project) return notFound("Project");

    const result = await parseBody(request);
    if ("error" in result) return result.error;

    const parsed = superAdminOverrideSchema.safeParse(result.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const cycleEnd = getCurrentCycleEnd(project.createdAt);
    const overrideActive =
      project.capOverrideUsd !== null &&
      project.capOverrideExpiresAt !== null &&
      project.capOverrideExpiresAt.getTime() > Date.now();

    const currentOverride = overrideActive
      ? new Prisma.Decimal(project.capOverrideUsd!)
      : new Prisma.Decimal(0);
    const newOverride = currentOverride.plus(parsed.data.extraUsd);

    const updated = await prisma.project.update({
      where: { id: projectId },
      data: {
        capOverrideUsd: newOverride,
        capOverrideExpiresAt: cycleEnd,
      },
      select: {
        capOverrideUsd: true,
        capOverrideExpiresAt: true,
      },
    });

    log.info("[ProjectCap] Override granted", {
      action: "grant_override",
      entity: "projectCap",
      userId: session.user.id,
      projectId,
      extraUsd: parsed.data.extraUsd,
      newTotalOverride: Number(newOverride.toFixed(2)),
      expiresAt: cycleEnd.toISOString(),
    });

    return success({
      capOverrideUsd: Number(updated.capOverrideUsd!.toString()),
      capOverrideExpiresAt: updated.capOverrideExpiresAt!.toISOString(),
    });
  } catch (error) {
    return serverError(error, "POST /api/projects/[id]/usage/override");
  }
}
