import { NextRequest } from "next/server";
import {
  getAuthSession,
  success,
  unauthorized,
  notFound,
  serverError,
} from "@/lib/api/helpers";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import {
  computeEffectiveCap,
  getCurrentCycleStart,
  getCurrentCycleEnd,
} from "@/lib/usage/enforce";
import { Prisma } from "@/generated/prisma";
import { getAuditBackendStatus } from "@/lib/audit/backend";

type RouteContext = { params: Promise<{ id: string }> };

type BreakdownRow = {
  kind: string;
  cost: number;
  tokens: number;
  callCount: number;
};

export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const { id: projectId } = await context.params;

    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: session.user.id, deletedAt: null },
      select: {
        id: true,
        createdAt: true,
        monthlyUsdCap: true,
        capAlertThreshold: true,
        capOverrideUsd: true,
        capOverrideExpiresAt: true,
      },
    });
    if (!project) return notFound("Project");

    const cycleStart = getCurrentCycleStart(project.createdAt);
    const cycleEnd = getCurrentCycleEnd(project.createdAt);
    const effectiveCap = computeEffectiveCap(project);

    const grouped = await prisma.apiUsage.groupBy({
      by: ["kind"],
      where: {
        projectId,
        createdAt: { gte: cycleStart },
      },
      _sum: {
        costUsd: true,
        inputTokens: true,
        outputTokens: true,
      },
      _count: { _all: true },
    });

    const breakdown: BreakdownRow[] = grouped.map((row) => ({
      kind: row.kind,
      cost: Number((row._sum.costUsd ?? new Prisma.Decimal(0)).toFixed(4)),
      tokens: (row._sum.inputTokens ?? 0) + (row._sum.outputTokens ?? 0),
      callCount: row._count._all,
    }));

    const currentSpend = grouped.reduce(
      (acc, row) => acc.plus(row._sum.costUsd ?? new Prisma.Decimal(0)),
      new Prisma.Decimal(0)
    );

    const percent =
      effectiveCap === null || effectiveCap.equals(0)
        ? 0
        : Number(currentSpend.dividedBy(effectiveCap).times(100).toFixed(2));

    const overrideActive =
      project.capOverrideUsd !== null &&
      project.capOverrideExpiresAt !== null &&
      project.capOverrideExpiresAt.getTime() > Date.now();

    const monthlyUsdCap =
      project.monthlyUsdCap === null
        ? null
        : Number(new Prisma.Decimal(project.monthlyUsdCap).toFixed(2));

    // The instance engine: on a CLI engine the card explains why the spend
    // stays at $0. getAuditBackendStatus never throws.
    const { engine } = await getAuditBackendStatus();

    log.debug("[Projects] usage fetched", { userId: session.user.id, projectId });
    return success({
      currentSpend: Number(currentSpend.toFixed(4)),
      effectiveCap: effectiveCap === null ? null : Number(effectiveCap.toFixed(2)),
      monthlyUsdCap,
      cycleStart: cycleStart.toISOString(),
      cycleEnd: cycleEnd.toISOString(),
      percent,
      breakdown,
      capAlertThreshold: project.capAlertThreshold,
      override: overrideActive
        ? {
            extraUsd: Number(
              new Prisma.Decimal(project.capOverrideUsd!).toFixed(2)
            ),
            expiresAt: project.capOverrideExpiresAt!.toISOString(),
          }
        : null,
      engine,
    });
  } catch (error) {
    return serverError(error, "GET /api/projects/[id]/usage");
  }
}
