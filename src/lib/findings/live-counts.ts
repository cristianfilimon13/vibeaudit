import { FindingStatus, type Prisma } from "@/generated/prisma";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import {
  isEvaluatedResult,
  newestResultPerDomain,
  runCoverage,
  type CoverageResult,
} from "@/lib/audit/run-coverage";
import { prisma } from "@/lib/prisma";
import { emptySeverityCount, type SeverityCount } from "@/lib/findings/grade";
import {
  GRADE_BEARING_STATUSES,
  deriveLiveGradeFromCounts,
  type LiveGrade,
} from "@/lib/findings/live-grade";

/**
 * The run whose numbers every count surface shows: the project's latest
 * COMPLETED run on the main branch, by `completedAt`, wherever it sits in the run
 * history. A run on another branch (`offMain`) never changes the project's grade,
 * counts or trend. Use it as the `auditRuns` relation args of a project query.
 */
export const LAST_COMPLETED_RUN_ARGS = {
  where: { deletedAt: null, status: "COMPLETED", offMain: false },
  orderBy: { completedAt: "desc" },
  take: 1,
} satisfies Prisma.Project$auditRunsArgs;

/**
 * The grade-bearing finding set as a Prisma filter: the DB twin of
 * `isGradeBearing()`. Live, visible in the report, OPEN or RESOLVED. Every
 * surface that shows a run's severity counts (project page, projects list,
 * sidebar) filters with it, so they all show one number.
 */
export const GRADE_BEARING_FINDING_WHERE = {
  deletedAt: null,
  visibleInReport: true,
  status: { in: GRADE_BEARING_STATUSES.map((status) => FindingStatus[status]) },
} satisfies Prisma.FindingWhereInput;

export type GradeBearingCountsByResult = Record<string, SeverityCount>;

/**
 * Severity counts of the grade-bearing set, keyed by `auditResultId`. A finding
 * counts at the reviewer's severity when the reviewer changed it
 * (`reviewedSeverity ?? severity`), like `aggregateCounts()`. One `groupBy`:
 * no finding rows are loaded. `scope` narrows the findings (result ids, user).
 * Inside a transaction, pass its client. A result with no grade-bearing finding
 * has no key.
 */
export async function countGradeBearingByResult(
  scope: Prisma.FindingWhereInput,
  db: Pick<Prisma.TransactionClient, "finding"> = prisma
): Promise<GradeBearingCountsByResult> {
  const groups = await db.finding.groupBy({
    by: ["auditResultId", "severity", "reviewedSeverity"],
    where: { ...scope, ...GRADE_BEARING_FINDING_WHERE },
    _count: { _all: true },
  });

  const counts: GradeBearingCountsByResult = {};
  for (const row of groups) {
    const bucket = (counts[row.auditResultId] ??= emptySeverityCount());
    bucket[row.reviewedSeverity ?? row.severity] += row._count._all;
  }
  return counts;
}

/** The live grade of a run, and how much of the run it stands on. */
export type RunLiveGrade = LiveGrade & { coverage: RunCoverage };

/**
 * The live grade of each run, from one grade-bearing count query over all their
 * results. The query is scoped to these results and not cached, so a status
 * change or a run that just completed shows on the next read. The newest result
 * of a domain stands for it; a partial run has counts but no overall grade. Pass
 * the live results only, selected with `COVERAGE_RESULT_SELECT`. A null run (a
 * project with no completed run) maps to null.
 */
export async function liveGradesForRuns<K>(
  runs: ReadonlyMap<K, { phasePlan: unknown; results: CoverageResult[] } | null>
): Promise<Map<K, RunLiveGrade | null>> {
  const covered = [...runs].map(([key, run]) => ({
    key,
    run: run && {
      results: newestResultPerDomain(run.results),
      coverage: runCoverage(run.phasePlan, run.results),
    },
  }));
  const resultIds = covered.flatMap(({ run }) => run?.results.map((result) => result.id) ?? []);
  const countsByResult =
    resultIds.length > 0 ? await countGradeBearingByResult({ auditResultId: { in: resultIds } }) : {};

  const grades = new Map<K, RunLiveGrade | null>();
  for (const { key, run } of covered) {
    if (!run) {
      grades.set(key, null);
      continue;
    }
    const results = run.results.map((result) => ({
      auditResultId: result.id,
      evaluated: isEvaluatedResult(result),
    }));
    grades.set(key, {
      ...deriveLiveGradeFromCounts(results, countsByResult, run.coverage),
      coverage: run.coverage,
    });
  }
  return grades;
}
