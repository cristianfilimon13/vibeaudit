import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  badRequest,
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { markVisibleOpenFindingsResolved } from "@/lib/findings/bulk-actions";
import { log } from "@/lib/logger";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id } = await context.params;

    const run = await prisma.auditRun.findFirst({
      where: {
        id,
        project: { userId: session.user.id, deletedAt: null },
        deletedAt: null,
      },
      select: {
        id: true,
        status: true,
        project: { select: { name: true } },
      },
    });

    if (!run) return notFound("Audit run");

    if (run.status !== "COMPLETED") {
      return badRequest("Can only mark findings resolved on completed runs");
    }

    const result = await markVisibleOpenFindingsResolved(run.id);

    log.info("[Findings] Bulk marked resolved", {
      action: "mark_resolved",
      entity: "findings",
      userId: session.user.id,
      runId: run.id,
      projectName: run.project.name,
      updated: result.updated,
    });

    return success(result);
  } catch (error) {
    return serverError(error, "POST /api/runs/[id]/findings/mark-resolved");
  }
}
