import type { Prisma } from "@/generated/prisma";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import {
  COVERAGE_RESULT_SELECT,
  newestResultPerDomain,
  runCoverage,
  type CoverageResult,
} from "@/lib/audit/run-coverage";
import {
  cleanupEffort,
  sumSeverityCounts,
  worstGrade,
  type CleanupEffort,
  type DomainGrade,
} from "@/lib/findings/grade";
import { countGradeBearingByResult } from "@/lib/findings/live-counts";

export interface RunOverallGrade {
  coverage: RunCoverage;
  /** Null on a partial run: a grade would hide the domains it does not cover. */
  overallGradeRefined: DomainGrade | null;
  overallCleanupEffort: CleanupEffort | null;
}

const RESULTS_PAGE_SIZE = 500;

/**
 * Every live result of a run, page by page. A limit on the whole list could drop
 * the only result of a domain: a domain can have one live result per prompt version.
 */
export async function readLiveResults(
  db: Prisma.TransactionClient,
  auditRunId: string,
): Promise<CoverageResult[]> {
  const results: CoverageResult[] = [];
  let page: CoverageResult[];
  do {
    const lastId = results.at(-1)?.id;
    page = await db.auditResult.findMany({
      where: { auditRunId, deletedAt: null, ...(lastId && { id: { gt: lastId } }) },
      select: COVERAGE_RESULT_SELECT,
      orderBy: { id: "asc" },
      take: RESULTS_PAGE_SIZE,
    });
    results.push(...page);
  } while (page.length === RESULTS_PAGE_SIZE);
  return results;
}

/**
 * The overall grade and effort of a run, from the rows as they are now. Every
 * writer of `AuditRun.overallGradeRefined` gets the two values from here, after
 * its own result and finding writes. Inside a transaction, pass its client.
 * It writes nothing.
 */
export async function computeRunOverallGrade(
  db: Prisma.TransactionClient,
  auditRunId: string,
): Promise<RunOverallGrade> {
  const run = await db.auditRun.findUnique({
    where: { id: auditRunId, deletedAt: null },
    select: { phasePlan: true },
  });
  if (!run) throw new Error(`Audit run ${auditRunId} not found`);

  const results = await readLiveResults(db, auditRunId);
  const coverage = runCoverage(run.phasePlan, results);
  if (!coverage.complete) {
    return { coverage, overallGradeRefined: null, overallCleanupEffort: null };
  }

  const newest = newestResultPerDomain(results);
  const countsByResult = await countGradeBearingByResult(
    { auditResultId: { in: newest.map(({ id }) => id) } },
    db,
  );
  return {
    coverage,
    overallGradeRefined: worstGrade(newest.map((result) => result.gradeRefined ?? result.grade)),
    overallCleanupEffort: cleanupEffort(sumSeverityCounts(Object.values(countsByResult)), "overall"),
  };
}
