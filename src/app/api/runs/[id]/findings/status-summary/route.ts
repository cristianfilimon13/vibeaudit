import { NextRequest } from "next/server";
import {
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { getFindingStatusSummary } from "@/lib/findings/bulk-actions";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_request: NextRequest, context: RouteContext) {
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
      select: { id: true },
    });

    if (!run) return notFound("Audit run");

    log.debug("[Runs] findings status-summary fetched", { userId: session.user.id, runId: id });
    return success(await getFindingStatusSummary(run.id));
  } catch (error) {
    return serverError(error, "GET /api/runs/[id]/findings/status-summary");
  }
}
