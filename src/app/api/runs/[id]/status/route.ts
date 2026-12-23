import { NextRequest } from "next/server";
import {
  getAuthSession,
  success,
  unauthorized,
  notFound,
  serverError,
} from "@/lib/api/helpers";
import {
  COVERAGE_RESULT_SELECT,
  frozenOverallGrade,
  runCoverage,
} from "@/lib/audit/run-coverage";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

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
      select: {
        id: true,
        status: true,
        retryCount: true,
        overallGrade: true,
        overallGradeRefined: true,
        phasePlan: true,
        errorMessage: true,
        startedAt: true,
        completedAt: true,
        results: {
          where: { deletedAt: null }, // Live results only
          select: COVERAGE_RESULT_SELECT,
        },
        _count: {
          // Count only live results (soft-deleted supersedes would inflate progress).
          select: { results: { where: { deletedAt: null } } },
        },
      },
    });

    if (!run) return notFound("Audit run");

    log.debug("[Runs] status polled", { userId: session.user.id, runId: id });
    const { phasePlan, results, overallGradeRefined, ...fields } = run;
    const coverage = runCoverage(phasePlan, results, fields.status);
    return success({
      ...fields,
      overallGrade: frozenOverallGrade({ ...fields, overallGradeRefined }, coverage),
      coverage,
    });
  } catch (error) {
    return serverError(error, "GET /api/runs/[id]/status");
  }
}
