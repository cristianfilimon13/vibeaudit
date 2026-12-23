import type { NextRequest } from "next/server";
import {
  badRequest,
  conflict,
  getAuthSession,
  notFound,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";
import { acquireDomainMatchLock, releaseDomainMatchLock } from "@/lib/audit/domain-match-lock";
import { loadDomainCompare } from "@/lib/audit/domain-match/compare";
import { runDomainMatch } from "@/lib/audit/domain-match/service";
import { prisma } from "@/lib/prisma";
import { auditExportDomainSchema } from "@/lib/schemas/audit-export";

type RouteContext = { params: Promise<{ id: string; domain: string; olderResultId: string }> };

const MATCH_IN_PROGRESS = "Matching is already in progress for these results";

export async function POST(_request: NextRequest, context: RouteContext) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const userId = session.user.id;
    const rateLimited = await enforceUserRateLimit(userId, "domain-match", {
      windowMs: 60_000,
      maxRequests: 10,
    });
    if (rateLimited) return rateLimited;

    const { id: runId, domain: rawDomain, olderResultId } = await context.params;
    const domain = auditExportDomainSchema.safeParse(rawDomain);
    if (!domain.success) return badRequest("Invalid domain");

    const args = { userId, runId, domain: domain.data, olderResultId };
    const comparison = await loadDomainCompare(args);
    if (!comparison) return notFound("Domain comparison");
    if (comparison.blocked === "NOT_GRADED") return conflict("The newer result has no grade");
    if (comparison.blocked === "NOT_CERTIFIED") {
      return conflict("These results were saved before complete-findings tracking, so they can't be matched");
    }

    const { match, live, older } = comparison;
    if (match.reauditRunning) return conflict("A re-audit is already running for this project");
    if (match.inProgress) return conflict(MATCH_IN_PROGRESS);
    // A fresh match with readable pairs is final. One whose pairs no longer
    // parse falls through: the service recomputes it.
    if (match.status === "COMPLETED" && !match.stale && comparison.groups) return success(comparison);

    const token = await acquireDomainMatchLock(live.resultId, older.resultId);
    if (!token) return conflict(MATCH_IN_PROGRESS);

    try {
      const run = await prisma.auditRun.findFirst({
        where: { id: runId, status: "COMPLETED", deletedAt: null, project: { userId, deletedAt: null } },
        select: { id: true, engine: true, engineModel: true },
      });
      if (!run) return notFound("Domain comparison");

      await runDomainMatch({
        auditRunId: run.id,
        newerResultId: live.resultId,
        olderResultId: older.resultId,
        trigger: "ON_DEMAND",
        engine: run.engine,
        engineModel: run.engineModel,
      });
    } finally {
      await releaseDomainMatchLock(live.resultId, older.resultId, token);
    }

    const refreshed = await loadDomainCompare(args);
    return refreshed ? success(refreshed) : notFound("Domain comparison");
  } catch (error) {
    return serverError(error, "POST /api/runs/[id]/domains/[domain]/compare/[olderResultId]/match");
  }
}
