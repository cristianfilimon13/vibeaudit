import {
  getAuthSession,
  success,
  unauthorized,
  serverError,
} from "@/lib/api/helpers";
import { COVERAGE_RESULT_SELECT } from "@/lib/audit/run-coverage";
import { emptySeverityCount, severityOrder } from "@/lib/findings/grade";
import { liveGradesForRuns } from "@/lib/findings/live-counts";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

export async function GET() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const userId = session.user.id;
    const now = Date.now();
    const weekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
    const fourteenDaysAgo = new Date(now - 14 * 24 * 60 * 60 * 1000);

    const [
      projectCount,
      allProjects,
      newProjectCount,
      runCount,
      openFindings,
      openFindingsBySeverityRaw,
      findingsCreatedLastWeek,
      findingsClosedLastWeek,
      runsLast14DaysRaw,
      statusCountsRaw,
      recentRuns,
    ] = await Promise.all([
      prisma.project.count({ where: { userId, deletedAt: null } }),
      prisma.project.findMany({
        where: { userId, deletedAt: null },
        select: { id: true, name: true },
        orderBy: { updatedAt: "desc" },
      }),
      prisma.project.count({
        where: {
          userId,
          deletedAt: null,
          auditRuns: { none: { status: "COMPLETED", deletedAt: null } },
        },
      }),
      prisma.auditRun.count({
        where: { project: { userId }, deletedAt: null },
      }),
      prisma.finding.count({
        where: {
          status: "OPEN",
          visibleInReport: true,
          deletedAt: null, // Exclude soft-deleted findings
          auditResult: { auditRun: { project: { userId }, deletedAt: null } },
        },
      }),
      prisma.finding.groupBy({
        by: ["severity"],
        where: {
          status: "OPEN",
          visibleInReport: true,
          deletedAt: null, // Exclude soft-deleted findings
          auditResult: { auditRun: { project: { userId }, deletedAt: null } },
        },
        _count: { _all: true },
      }),
      prisma.finding.count({
        where: {
          createdAt: { gte: weekAgo },
          visibleInReport: true,
          deletedAt: null, // Exclude soft-deleted findings
          auditResult: { auditRun: { project: { userId }, deletedAt: null } },
        },
      }),
      prisma.finding.count({
        where: {
          status: { not: "OPEN" },
          visibleInReport: true,
          updatedAt: { gte: weekAgo },
          createdAt: { lt: weekAgo },
          deletedAt: null, // Exclude soft-deleted findings
          auditResult: { auditRun: { project: { userId }, deletedAt: null } },
        },
      }),
      prisma.auditRun.findMany({
        where: {
          project: { userId },
          deletedAt: null,
          createdAt: { gte: fourteenDaysAgo },
        },
        select: { createdAt: true },
      }),
      prisma.auditRun.groupBy({
        by: ["status"],
        where: { project: { userId }, deletedAt: null },
        _count: { _all: true },
      }),
      prisma.auditRun.findMany({
        where: { project: { userId }, deletedAt: null },
        orderBy: { createdAt: "desc" },
        take: 50,
        select: {
          id: true,
          slug: true,
          runNumber: true,
          status: true,
          retryCount: true,
          branch: true,
          headSha: true,
          offMain: true,
          completedAt: true,
          createdAt: true,
          startedAt: true,
          errorMessage: true,
          project: { select: { id: true, slug: true, name: true } },
          phasePlan: true,
          // What the coverage needs; the grade itself comes from the findings below.
          results: { where: { deletedAt: null }, select: COVERAGE_RESULT_SELECT },
        },
      }),
    ]);

    // Runs per day — last 14 days ascending
    const runsByDay = new Map<string, number>();
    for (let d = 13; d >= 0; d--) {
      const day = new Date(now - d * 24 * 60 * 60 * 1000);
      runsByDay.set(day.toISOString().slice(0, 10), 0);
    }
    for (const run of runsLast14DaysRaw) {
      const key = new Date(run.createdAt).toISOString().slice(0, 10);
      if (runsByDay.has(key)) runsByDay.set(key, (runsByDay.get(key) ?? 0) + 1);
    }
    const runsPerDay = Array.from(runsByDay.entries()).map(([date, count]) => ({
      date,
      count,
    }));

    // Open findings by severity
    const openFindingsBySeverity = {
      CRITICAL: 0,
      HIGH: 0,
      MEDIUM: 0,
      LOW: 0,
      INFO: 0,
    };
    for (const row of openFindingsBySeverityRaw) {
      const key = row.severity as keyof typeof openFindingsBySeverity;
      if (key in openFindingsBySeverity)
        openFindingsBySeverity[key] = row._count._all;
    }

    // Delta vs last week: positive = more findings (regression), negative = fewer (improvement)
    const openFindingsVsLastWeek =
      findingsCreatedLastWeek - findingsClosedLastWeek;

    // Status counts for filter tabs
    const statusCounts = { COMPLETED: 0, RUNNING: 0, FAILED: 0 };
    for (const row of statusCountsRaw) {
      if (row.status === "COMPLETED") statusCounts.COMPLETED = row._count._all;
      else if (row.status === "RUNNING") statusCounts.RUNNING = row._count._all;
      else if (row.status === "FAILED") statusCounts.FAILED = row._count._all;
    }

    // Run numbers: read the persisted AuditRun.runNumber, so the page does not
    // load the entire run history per project and count in JS. As a
    // transitional fallback for rows that predate the backfill (runNumber IS NULL),
    // we compute the TRUE per-project ordinal from full history — but ONLY for the
    // projects that actually have a NULL row in this page. Post-backfill there are no
    // NULL rows, so the hot path issues no extra query. The
    // whole fallback goes away once no row has a NULL runNumber.
    const fallbackRunNumberById = new Map<string, number>();
    const nullRunNumberProjectIds = [
      ...new Set(
        recentRuns.filter((r) => r.runNumber == null).map((r) => r.project.id),
      ),
    ];
    if (nullRunNumberProjectIds.length > 0) {
      const historyRuns = await prisma.auditRun.findMany({
        where: { projectId: { in: nullRunNumberProjectIds }, deletedAt: null },
        select: { id: true, projectId: true },
        orderBy: { createdAt: "asc" },
      });
      const counterByProject = new Map<string, number>();
      for (const run of historyRuns) {
        const num = (counterByProject.get(run.projectId) ?? 0) + 1;
        counterByProject.set(run.projectId, num);
        fallbackRunNumberById.set(run.id, num);
      }
    }

    // The numbers of the run page: the live grade and counts of each run, from one
    // query over the findings of all of them.
    const liveGrades = await liveGradesForRuns(new Map(recentRuns.map((run) => [run.id, run])));

    const enrichedRuns = recentRuns.map((run) => {
      const live = liveGrades.get(run.id) ?? null;
      const severityCounts = live?.overall.counts ?? emptySeverityCount();
      const findingCount = severityOrder.reduce(
        (sum, severity) => sum + severityCounts[severity],
        0,
      );
      // A run in progress shows the findings it has so far. Only a completed run
      // has a grade, a score and an effort, and a partial one has none of them.
      const verdict = run.status === "COMPLETED" ? live : null;
      const durationMs =
        run.completedAt && run.startedAt
          ? new Date(run.completedAt).getTime() -
            new Date(run.startedAt).getTime()
          : null;

      return {
        id: run.id,
        slug: run.slug,
        status: run.status,
        retryCount: run.retryCount,
        overallGrade: verdict?.overall.grade ?? null,
        overallCleanupEffort: verdict?.overall.cleanupEffort ?? null,
        coverage: verdict?.coverage ?? null,
        branch: run.branch,
        headSha: run.headSha,
        offMain: run.offMain,
        completedAt: run.completedAt?.toISOString() ?? null,
        createdAt: run.createdAt.toISOString(),
        startedAt: run.startedAt?.toISOString() ?? null,
        errorMessage: run.errorMessage,
        project: run.project,
        runNumber: run.runNumber ?? fallbackRunNumberById.get(run.id) ?? 1,
        score: verdict?.overall.score ?? null,
        findingCount,
        severityCounts,
        durationMs,
      };
    });

    log.debug("[Dashboard] fetched", { userId });
    return success({
      stats: {
        projects: projectCount,
        newProjectCount,
        activeProjectCount: projectCount - newProjectCount,
        projectNames: allProjects.map((p) => p.name),
        runs: runCount,
        runsPerDay,
        openFindings,
        openFindingsVsLastWeek,
        openFindingsBySeverity,
      },
      recentRuns: enrichedRuns,
      statusCounts,
      allProjects: allProjects.map((p) => ({ id: p.id, name: p.name })),
    });
  } catch (error) {
    return serverError(error, "GET /api/dashboard");
  }
}
