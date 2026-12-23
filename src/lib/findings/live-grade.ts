import type { RunCoverage } from "@/lib/audit/coverage-message";
import {
  aggregateCounts,
  ceilingGrade,
  cleanupEffort,
  emptySeverityCount,
  severityOrder,
  worstGrade,
  type CleanupEffort,
  type DomainGrade,
  type GradeBearingFinding,
  type SeverityCount,
} from "@/lib/findings/grade";
import { gradeToScore } from "@/lib/redesign/severity";

/**
 * Live (read-time) audit grade.
 *
 * The grade shown across the app is NOT the frozen value stored on
 * `AuditRun.overallGradeRefined` / `AuditResult.gradeRefined` (those stay
 * immutable, written once at completion/reconcile, and are read only by
 * compare-run + the run-page baseline hint). Instead it is derived here, at
 * read time, from the *grade-bearing* finding set so it recomputes as the user
 * verifies fixes.
 *
 * Grade-bearing set = visible findings whose status is OPEN or RESOLVED.
 * RESOLVED (user-claimed, unverified) still counts — the grade only improves
 * once a fix is verified to FIXED (anti-gaming). FIXED, ACCEPTED_RISK and
 * FALSE_POSITIVE all drop out of the grade.
 *
 * Findings alone cannot tell a clean domain from one nobody audited: both have
 * none. So every caller also says which results were evaluated and whether the
 * run covers all its domains (`@/lib/audit/run-coverage`). Without a finished
 * audit there is no grade.
 *
 * Pure module — no Prisma / DB / logging. Callers pass already-loaded findings
 * (or counts agregated upstream).
 */

export const GRADE_BEARING_STATUSES = ["OPEN", "RESOLVED"] as const;

export interface GradeBearingStatusFinding {
  status?: string | null;
  visibleInReport?: boolean;
}

export function isGradeBearing(finding: GradeBearingStatusFinding): boolean {
  if (finding.visibleInReport === false) return false;
  const status = finding.status?.trim().toUpperCase();
  return status === "OPEN" || status === "RESOLVED";
}

export interface LiveGradeFinding extends GradeBearingFinding, GradeBearingStatusFinding {
  auditResultId: string;
}

export interface LiveGradeResult {
  auditResultId: string;
  /** The audit of the domain finished (`isEvaluatedResult`). */
  evaluated: boolean;
}

/** The grade, effort and score are null together: the audit did not finish. */
export interface LiveDomainGrade {
  grade: DomainGrade | null;
  cleanupEffort: CleanupEffort | null;
  score: number | null;
  counts: SeverityCount;
}

export interface LiveGrade {
  /** The grade, effort and score are null together: the run is partial. */
  overall: {
    grade: DomainGrade | null;
    cleanupEffort: CleanupEffort | null;
    score: number | null;
    counts: SeverityCount;
  };
  domains: Record<string, LiveDomainGrade>;
  /** Every domain was audited and no grade-bearing finding is left. */
  allClear: boolean;
}

/**
 * Derive the full live grade bundle (overall + per-domain) from the run's
 * findings. Every domain in `results` gets an entry — an evaluated domain with
 * no grade-bearing findings resolves to a clean A, and one that was not
 * evaluated keeps its counts but has no grade. The overall letter is the worst
 * domain grade; the overall score is the mean of domain scores (matching the
 * existing project-page aggregation). Both need every domain of the run, so
 * they are null when `coverage` is not complete. The score follows the letter
 * (`gradeToScore`) — cleanup effort is the axis that decreases smoothly.
 */
export function deriveLiveGrade(
  results: LiveGradeResult[],
  findings: LiveGradeFinding[],
  coverage: Pick<RunCoverage, "complete">
): LiveGrade {
  const byResult = new Map<string, LiveGradeFinding[]>();
  for (const finding of findings.filter(isGradeBearing)) {
    const bucket = byResult.get(finding.auditResultId);
    if (bucket) bucket.push(finding);
    else byResult.set(finding.auditResultId, [finding]);
  }

  const countsByResult: Record<string, SeverityCount> = {};
  for (const [auditResultId, bucket] of byResult) {
    countsByResult[auditResultId] = aggregateCounts(bucket);
  }

  return deriveLiveGradeFromCounts(results, countsByResult, coverage);
}

/**
 * The same live grade, from severity counts that were already reduced to the
 * grade-bearing set upstream (`countGradeBearingByResult` in
 * `@/lib/findings/live-counts`). The projects list and the sidebar use it, so
 * they show the project page's numbers without loading every finding row. A
 * result with no entry in `countsByResult` has no grade-bearing findings, and an
 * entry of a result outside `results` does not count.
 */
export function deriveLiveGradeFromCounts(
  results: LiveGradeResult[],
  countsByResult: Record<string, SeverityCount>,
  coverage: Pick<RunCoverage, "complete">
): LiveGrade {
  const domains: Record<string, LiveDomainGrade> = {};
  const overallCounts = emptySeverityCount();
  for (const { auditResultId, evaluated } of results) {
    const counts = { ...(countsByResult[auditResultId] ?? emptySeverityCount()) };
    for (const severity of severityOrder) overallCounts[severity] += counts[severity];
    domains[auditResultId] = { ...gradeDomain(counts, evaluated), counts };
  }

  const overall = coverage.complete ? gradeOverall(Object.values(domains), overallCounts) : null;
  return {
    overall: { ...(overall ?? NO_GRADE), counts: overallCounts },
    domains,
    allClear: overall !== null && severityOrder.every((severity) => overallCounts[severity] === 0),
  };
}

const NO_GRADE = { grade: null, cleanupEffort: null, score: null } as const;

function gradeDomain(
  counts: SeverityCount,
  evaluated: boolean
): Omit<LiveDomainGrade, "counts"> {
  if (!evaluated) return NO_GRADE;
  const grade = ceilingGrade(counts);
  return { grade, cleanupEffort: cleanupEffort(counts, "domain"), score: gradeToScore(grade) };
}

/** Null without domains, or when one of them has no grade to put in the mean. */
function gradeOverall(domains: LiveDomainGrade[], counts: SeverityCount) {
  const scores = domains.flatMap(({ score }) => (score === null ? [] : [score]));
  if (scores.length === 0 || scores.length < domains.length) return null;
  return {
    grade: worstGrade(domains.map(({ grade }) => grade)),
    cleanupEffort: cleanupEffort(counts, "overall"),
    score: Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length),
  };
}

/**
 * Baseline-hint predicate for the run page.
 *
 * A is best, E worst. On a finished run the live grade only ever improves (FIXED
 * removes findings; nothing adds active findings to an old run), so the "↑ from
 * {baseline} at audit time" hint shows only when the live letter ranks strictly
 * better than the frozen baseline (`overallGradeRefined`). Equal or worse → no
 * hint; missing/unknown letters → no hint. Case-insensitive.
 */
const GRADE_RANK_ORDER = ["A", "B", "C", "D", "E"] as const;

export function isGradeImproved(
  live: string | null | undefined,
  baseline: string | null | undefined
): boolean {
  if (!live || !baseline) return false;
  const liveRank = GRADE_RANK_ORDER.indexOf(live.toUpperCase() as (typeof GRADE_RANK_ORDER)[number]);
  const baselineRank = GRADE_RANK_ORDER.indexOf(
    baseline.toUpperCase() as (typeof GRADE_RANK_ORDER)[number]
  );
  return liveRank >= 0 && baselineRank >= 0 && liveRank < baselineRank;
}
