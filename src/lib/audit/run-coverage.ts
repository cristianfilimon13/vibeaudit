import type { AuditDomain, AuditRunStatus, Prisma } from "@/generated/prisma";
import type { RunCoverage } from "@/lib/audit/coverage-message";
import { parseAuditPhasePlan } from "@/lib/audit/live-audit-progress";
import { isTerminalStatus } from "@/lib/audit/run-statuses";
import { DOMAIN_ORDER } from "@/lib/domain-labels";

/**
 * The one rule that says which domains of a run have a valid result. Server
 * only: the plan parser loads the Prisma client. A client component gets the
 * coverage from the API and reads it with `@/lib/audit/coverage-message`.
 *
 * Every function here takes live results only (`deletedAt: null`).
 */

export interface CoverageGradeFields {
  grade: string | null;
  gradeRefined: string | null;
  findingsCompleteAt: Date | null;
}

export interface CoverageIdentity {
  id: string;
  createdAt: Date;
  auditPrompt: { domain: AuditDomain };
}

export type CoverageResult = CoverageGradeFields & CoverageIdentity;

/** The columns the rule reads. No report text, so a list page can select them. */
export const COVERAGE_RESULT_SELECT = {
  id: true,
  grade: true,
  gradeRefined: true,
  findingsCompleteAt: true,
  createdAt: true,
  auditPrompt: { select: { domain: true } },
} satisfies Prisma.AuditResultSelect;

/**
 * True when the audit of the domain finished. A failed domain can still have a
 * refined grade from static or carried-over findings alone: without a raw grade
 * and without the completion mark, that grade does not count.
 */
export function isEvaluatedResult(result: CoverageGradeFields): boolean {
  if (result.grade === null && result.findingsCompleteAt === null) return false;
  return (result.gradeRefined ?? result.grade) !== null;
}

/**
 * The result that stands for each domain: the newest one. A run holds two live
 * results of a domain when a re-audit used another prompt than the run.
 */
export function newestResultPerDomain<T extends CoverageIdentity>(results: readonly T[]): T[] {
  const newest = new Map<AuditDomain, T>();
  for (const result of results) {
    const current = newest.get(result.auditPrompt.domain);
    if (!current || isNewer(result, current)) newest.set(result.auditPrompt.domain, result);
  }
  return results.filter((result) => newest.get(result.auditPrompt.domain) === result);
}

/**
 * How much of a run was audited. The domains of a run are those of its stored
 * plan, plus the domain of any result outside the plan. Without a valid plan,
 * they are the domains of its results.
 *
 * A planned domain with no result is missing once the run ended. Pass the status
 * of a run that can still be active: its domain is pending then, so it is
 * neither evaluated nor in `notEvaluated`.
 */
export function runCoverage(
  phasePlan: unknown,
  results: readonly CoverageResult[],
  status?: AuditRunStatus,
): RunCoverage {
  const plan = parseAuditPhasePlan(phasePlan);
  const resultByDomain = new Map(
    newestResultPerDomain(results).map((result) => [result.auditPrompt.domain, result]),
  );
  const planned = new Set(plan?.flat() ?? []);
  const outsidePlan = [...resultByDomain.keys()]
    .filter((domain) => !planned.has(domain))
    .sort((a, b) => DOMAIN_ORDER.indexOf(a) - DOMAIN_ORDER.indexOf(b));
  const domains = [...planned, ...outsidePlan];

  const ended = status === undefined || isTerminalStatus(status);
  const notEvaluated: RunCoverage["notEvaluated"] = [];
  let evaluated = 0;
  for (const domain of domains) {
    const result = resultByDomain.get(domain);
    if (result && isEvaluatedResult(result)) evaluated += 1;
    else if (result) notEvaluated.push({ domain, outcome: "FAILED" });
    else if (ended) notEvaluated.push({ domain, outcome: "MISSING" });
  }

  return {
    basis: plan ? "plan" : "rows",
    planned: domains.length,
    evaluated,
    notEvaluated,
    complete: domains.length > 0 && evaluated === domains.length,
  };
}

/**
 * True when the run can show an overall grade, score and effort: it completed
 * and every domain was audited. A canceled run has the grades of its domains only.
 */
export function hasOverallVerdict(status: AuditRunStatus, coverage: RunCoverage): boolean {
  return status === "COMPLETED" && coverage.complete;
}

/**
 * The overall grade stored when the run finished, or null for a run without an
 * overall verdict: older runs stored a grade that did not cover every domain.
 */
export function frozenOverallGrade(
  run: {
    status: AuditRunStatus;
    overallGrade: string | null;
    overallGradeRefined: string | null;
  },
  coverage: RunCoverage,
): string | null {
  return hasOverallVerdict(run.status, coverage) ? run.overallGradeRefined ?? run.overallGrade : null;
}

function isNewer(a: CoverageIdentity, b: CoverageIdentity): boolean {
  const delta = a.createdAt.getTime() - b.createdAt.getTime();
  return delta === 0 ? a.id > b.id : delta > 0;
}
