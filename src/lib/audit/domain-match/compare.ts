import type { AuditDomain, DomainMatchStatus, Prisma } from "@/generated/prisma";
import { readAuditOneLock } from "@/lib/audit/audit-one-lock";
import { isDomainMatchLockHeld } from "@/lib/audit/domain-match-lock";
import { isEvaluatedResult } from "@/lib/audit/run-coverage";
import { severityOrder } from "@/lib/findings/grade";
import {
  deriveLiveGrade,
  type LiveDomainGrade,
  type LiveGradeFinding,
} from "@/lib/findings/live-grade";
import { MARK_ORIGIN_SELECT, visibleMarkOrigin } from "@/lib/findings/mark-origin";
import { groupIntoTiers, type FindingTierInput } from "@/lib/findings/tiers";
import { prisma } from "@/lib/prisma";
import { effectiveSeverity, sortBySeverityWorstFirst } from "@/lib/redesign/severity";
import {
  DOMAIN_HISTORY_LIMIT,
  domainHistoryWhere,
  isGradedResult,
  isMatchableResult,
  visibleFindingsOfResultWhere,
} from "./history";
import { isDomainMatchStale } from "./inputs";
import { buildDomainFindingLabels } from "./labels";
import { parseStoredDomainMatchPairs } from "./parse";
import { DOMAIN_MATCH_ERROR_CODES, type DomainMatchPair } from "./types";
import type {
  DomainCompareFinding,
  DomainCompareResponse,
  DomainFindingLabelsResponse,
  DomainHistoryResponse,
} from "./compare-types";

type DomainReadArgs = { userId: string; runId: string; domain: AuditDomain };
type DomainCompareReadArgs = DomainReadArgs & { olderResultId: string };

const resultSelect = {
  id: true,
  auditRunId: true,
  auditPromptId: true,
  createdAt: true,
  deletedAt: true,
  grade: true,
  gradeRefined: true,
  findingsCompleteAt: true,
} satisfies Prisma.AuditResultSelect;

const gradeFindingSelect = {
  auditResultId: true,
  severity: true,
  reviewedSeverity: true,
  status: true,
} satisfies Prisma.FindingSelect;

const compareFindingSelect = {
  ...gradeFindingSelect,
  ...MARK_ORIGIN_SELECT,
  id: true,
  title: true,
  description: true,
  source: true,
  category: true,
  filePath: true,
  lineNumber: true,
  codeSnippet: true,
  suggestion: true,
  acceptedRiskId: true,
  acceptedRisk: { where: { deletedAt: null }, select: { arId: true, title: true } },
  lineageStatus: true,
  createdAt: true,
} satisfies Prisma.FindingSelect;

const compareMatchSelect = {
  status: true,
  trigger: true,
  inputsHash: true,
  errorCode: true,
  matchedAt: true,
  marksMovedAt: true,
  pairs: true,
} satisfies Prisma.DomainResultMatchSelect;

const labelFindingSelect = {
  id: true,
  auditResultId: true,
  title: true,
  severity: true,
  reviewedSeverity: true,
  category: true,
  filePath: true,
  lineNumber: true,
  description: true,
} satisfies Prisma.FindingSelect;

type Result = Prisma.AuditResultGetPayload<{ select: typeof resultSelect }>;
type CompareFindingRow = Prisma.FindingGetPayload<{ select: typeof compareFindingSelect }>;
type CompareGroups = NonNullable<DomainCompareResponse["groups"]>;
type MatchInputFinding = Parameters<typeof isDomainMatchStale>[1][number];
type StoredMatch = { status: DomainMatchStatus; inputsHash: string; pairs: Prisma.JsonValue | null };

/**
 * The pairs of a stored match, when they still describe both results. The
 * compare page groups by this rule and the domain page labels by it, so the
 * two always agree on which findings are new.
 */
function usableMatchPairs(
  match: StoredMatch | undefined,
  older: Result,
  newer: Result,
  olderFindings: MatchInputFinding[],
  newerFindings: MatchInputFinding[],
): DomainMatchPair[] | null {
  if (match?.status !== "COMPLETED") return null;
  if (!isMatchableResult(older) || !isMatchableResult(newer)) return null;
  if (isDomainMatchStale(match.inputsHash, olderFindings, newerFindings)) return null;
  return parseStoredDomainMatchPairs(match.pairs);
}

function scopedLiveResultWhere({ userId, runId, domain }: DomainReadArgs): Prisma.AuditResultWhereInput {
  return {
    auditRunId: runId,
    auditRun: {
      status: "COMPLETED",
      deletedAt: null,
      project: { userId, deletedAt: null },
    },
    deletedAt: null,
    auditPrompt: { domain },
  };
}

/**
 * The live grade of each result, by id. The results are versions of one domain,
 * not the domains of a run, so there is no overall grade to read.
 */
function gradeVersions(results: Result[], findings: LiveGradeFinding[]): Record<string, LiveDomainGrade> {
  return deriveLiveGrade(
    results.map((result) => ({ auditResultId: result.id, evaluated: isEvaluatedResult(result) })),
    findings,
    { complete: false },
  ).domains;
}

function describeResult(result: Result, grade: LiveDomainGrade) {
  const evaluated = isEvaluatedResult(result);
  return {
    resultId: result.id,
    createdAt: result.createdAt.toISOString(),
    supersededAt: result.deletedAt?.toISOString() ?? null,
    grade: evaluated ? grade.grade : null,
    score: evaluated ? grade.score : null,
    certified: result.findingsCompleteAt !== null,
  };
}

function orderFindings<T extends FindingTierInput & { severity: string; reviewedSeverity?: string | null }>(
  findings: T[],
): T[] {
  const tiers = groupIntoTiers(sortBySeverityWorstFirst(findings, effectiveSeverity));
  return [...tiers.active, ...tiers.accepted, ...tiers.falsePositive, ...tiers.resolved];
}

function buildOrderedGroups(
  older: DomainCompareFinding[],
  newer: DomainCompareFinding[],
  pairs: DomainMatchPair[],
): CompareGroups {
  const newerIds = new Set(newer.map(({ id }) => id));
  const newerIdByOlderId = new Map(pairs.map(({ olderFindingId, newerFindingId }) => [olderFindingId, newerFindingId]));
  const olderByNewerId = new Map<string, DomainCompareFinding[]>();
  const groups: CompareGroups = { fixed: [], stillThere: [], new: [] };

  for (const finding of older) {
    const newerId = newerIdByOlderId.get(finding.id);
    if (newerId === undefined || !newerIds.has(newerId)) {
      groups.fixed.push(finding);
      continue;
    }

    const matchedOlder = olderByNewerId.get(newerId);
    if (matchedOlder) matchedOlder.push(finding);
    else olderByNewerId.set(newerId, [finding]);
  }

  for (const finding of newer) {
    const matchedOlder = olderByNewerId.get(finding.id);
    if (!matchedOlder) {
      groups.new.push(finding);
      continue;
    }

    const from = matchedOlder.reduce((worst, { severity }) =>
      severityOrder.indexOf(severity) < severityOrder.indexOf(worst) ? severity : worst,
    matchedOlder[0].severity);
    groups.stillThere.push({
      newer: finding,
      older: matchedOlder,
      severityChange: from === finding.severity ? null : { from, to: finding.severity },
      cameBack: matchedOlder.some(({ status }) => status === "FIXED" || status === "RESOLVED"),
    });
  }

  return groups;
}

export function buildDomainCompareGroups(
  older: DomainCompareFinding[],
  newer: DomainCompareFinding[],
  pairs: DomainMatchPair[],
): NonNullable<DomainCompareResponse["groups"]> {
  return buildOrderedGroups(orderFindings(older), orderFindings(newer), pairs);
}

export async function loadDomainHistory(args: DomainReadArgs): Promise<DomainHistoryResponse | null> {
  // A re-audit can replace the live result between reads. Keep the result IDs,
  // their visibility windows and their findings in the same database snapshot.
  return prisma.$transaction(async (tx) => {
    const live = await tx.auditResult.findFirst({
      where: scopedLiveResultWhere(args),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        ...resultSelect,
        auditRun: { select: { runNumber: true, project: { select: { name: true } } } },
      },
    });
    if (!live) return null;

    const history = await tx.auditResult.findMany({
      where: domainHistoryWhere(live),
      orderBy: { deletedAt: "desc" },
      take: DOMAIN_HISTORY_LIMIT,
      select: {
        ...resultSelect,
        olderMatches: {
          where: { auditRunId: live.auditRunId, newerResultId: live.id },
          select: { status: true },
        },
      },
    });

    const results = [live, ...history];
    const findings = await tx.finding.findMany({
      where: { OR: results.map(visibleFindingsOfResultWhere) },
      select: gradeFindingSelect,
    });
    const domains = gradeVersions(results, findings);
    const visibleCounts = new Map<string, number>();
    for (const { auditResultId } of findings) {
      visibleCounts.set(auditResultId, (visibleCounts.get(auditResultId) ?? 0) + 1);
    }

    return {
      live: {
        ...describeResult(live, domains[live.id]),
        visibleFindingCount: visibleCounts.get(live.id) ?? 0,
        matchState: null,
      },
      history: history.map((result) => ({
        ...describeResult(result, domains[result.id]),
        visibleFindingCount: visibleCounts.get(result.id) ?? 0,
        matchState: result.olderMatches[0]?.status ?? "NONE",
      })),
      run: { runNumber: live.auditRun.runNumber, projectName: live.auditRun.project.name },
    };
  }, { isolationLevel: "RepeatableRead" });
}

/**
 * Labels the visible live findings of a re-audited domain as New or Still
 * there (see `buildDomainFindingLabels`). Reads stored matches only: no LLM
 * call, no write.
 */
export async function loadDomainFindingLabels(
  args: DomainReadArgs,
): Promise<DomainFindingLabelsResponse | null> {
  // One snapshot: a re-audit can replace the live result between reads.
  return prisma.$transaction(async (tx) => {
    const live = await tx.auditResult.findFirst({
      where: scopedLiveResultWhere(args),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: resultSelect,
    });
    if (!live) return null;

    // One row past the limit tells a cut history from a complete one.
    const replaced = await tx.auditResult.findMany({
      where: domainHistoryWhere(live),
      orderBy: { deletedAt: "desc" },
      take: DOMAIN_HISTORY_LIMIT + 1,
      select: resultSelect,
    });
    if (replaced.length === 0) return { labels: {} };
    const truncated = replaced.length > DOMAIN_HISTORY_LIMIT;
    const results = [live, ...replaced.slice(0, DOMAIN_HISTORY_LIMIT)];
    // Each result and the result it replaced: the links of the chain.
    const neighbours = results.slice(1).map((older, index) => ({ older, newer: results[index] }));

    const findings = await tx.finding.findMany({
      where: { OR: results.map(visibleFindingsOfResultWhere) },
      select: labelFindingSelect,
    });
    const matches = await tx.domainResultMatch.findMany({
      where: {
        auditRunId: live.auditRunId,
        OR: neighbours.map(({ older, newer }) => ({ olderResultId: older.id, newerResultId: newer.id })),
      },
      select: { olderResultId: true, newerResultId: true, status: true, inputsHash: true, pairs: true },
    });

    const findingsOf = (resultId: string) =>
      findings.filter(({ auditResultId }) => auditResultId === resultId);
    const links = neighbours.map(({ older, newer }) => usableMatchPairs(
      matches.find((match) => match.olderResultId === older.id && match.newerResultId === newer.id),
      older,
      newer,
      findingsOf(older.id),
      findingsOf(newer.id),
    ));

    return {
      labels: buildDomainFindingLabels({
        results,
        links,
        liveFindingIds: findingsOf(live.id).map(({ id }) => id),
        truncated,
      }),
    };
  }, { isolationLevel: "RepeatableRead" });
}

function toCompareFinding(finding: CompareFindingRow): DomainCompareFinding {
  const {
    id, title, description, severity, reviewedSeverity, status, source, category, filePath,
    lineNumber, codeSnippet, suggestion, acceptedRiskId, acceptedRisk, createdAt,
  } = finding;
  return {
    id, title, description,
    severity: reviewedSeverity ?? severity,
    auditorSeverity: reviewedSeverity !== null && reviewedSeverity !== severity ? severity : null,
    status, source, category, filePath, lineNumber, codeSnippet, suggestion, acceptedRiskId, acceptedRisk,
    markMovedFrom: visibleMarkOrigin(finding),
    createdAt: createdAt.toISOString(),
  };
}

function readComparison(args: DomainCompareReadArgs) {
  return prisma.$transaction(async (tx) => {
    const live = await tx.auditResult.findFirst({
      where: scopedLiveResultWhere(args),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { ...resultSelect, auditRun: { select: { projectId: true } } },
    });
    if (!live) return null;

    const older = await tx.auditResult.findFirst({
      where: { ...domainHistoryWhere(live), id: args.olderResultId },
      select: {
        ...resultSelect,
        olderMatches: {
          where: { auditRunId: live.auditRunId, newerResultId: live.id },
          select: compareMatchSelect,
        },
      },
    });
    if (!older) return null;

    const findings = await tx.finding.findMany({
      where: { OR: [visibleFindingsOfResultWhere(older), visibleFindingsOfResultWhere(live)] },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: compareFindingSelect,
    });

    return { live, older, findings, match: older.olderMatches[0] };
  }, { isolationLevel: "RepeatableRead" });
}

async function readComparisonWithLocks(args: DomainCompareReadArgs) {
  const comparison = await readComparison(args);
  if (!comparison) return null;

  const { live, older } = comparison;
  const [matchLockHeld, auditOneLock] = await Promise.all([
    isDomainMatchLockHeld(live.id, older.id),
    readAuditOneLock(live.auditRun.projectId),
  ]);
  const reauditRunning = auditOneLock.status === "auditing";
  const inProgress = matchLockHeld || (reauditRunning && auditOneLock.domain === args.domain);
  return { ...comparison, reauditRunning, inProgress };
}

export async function loadDomainCompare(args: DomainCompareReadArgs): Promise<DomainCompareResponse | null> {
  let comparison = await readComparisonWithLocks(args);
  // The locks are read after the snapshot. A matcher publishes its result and
  // only then releases its lock, so a PENDING snapshot with no lock holder can
  // be a match that committed in between. Read once more: a PENDING row that is
  // still unheld is an orphan, and the client may retry it.
  if (comparison && comparison.match?.status === "PENDING" && !comparison.inProgress) {
    comparison = await readComparisonWithLocks(args);
  }
  if (!comparison) return null;

  const { live, older, findings, match, reauditRunning, inProgress } = comparison;

  const domains = gradeVersions([live, older], findings);
  const liveSide = { ...describeResult(live, domains[live.id]), counts: domains[live.id].counts };
  const olderSide = { ...describeResult(older, domains[older.id]), counts: domains[older.id].counts };
  const score = liveSide.score !== null && olderSide.score !== null
    ? liveSide.score - olderSide.score
    : null;

  let blocked: DomainCompareResponse["blocked"] = null;
  if (!isGradedResult(live)) blocked = "NOT_GRADED";
  else if (!isMatchableResult(live) || !isMatchableResult(older)) blocked = "NOT_CERTIFIED";

  const olderFindings = findings.filter(({ auditResultId }) => auditResultId === older.id);
  const newerFindings = findings.filter(({ auditResultId }) => auditResultId === live.id);
  const stale = match !== undefined && isDomainMatchStale(match.inputsHash, olderFindings, newerFindings);
  const status = match?.status ?? "NONE";
  const errorCode = DOMAIN_MATCH_ERROR_CODES.find((code) => code === match?.errorCode) ?? null;
  const pairs = blocked === null
    ? usableMatchPairs(match, older, live, olderFindings, newerFindings)
    : null;
  // The service recomputes a fresh COMPLETED match whose pairs it cannot read.
  const unreadable = status === "COMPLETED" && !stale && blocked === null && pairs === null;
  const retryable = blocked === null && !inProgress && !reauditRunning
    && (stale || unreadable || (status === "FAILED" && errorCode !== "TOO_LARGE") || status === "PENDING");

  const olderRows = orderFindings(olderFindings).map(toCompareFinding);
  const newerRows = orderFindings(newerFindings).map(toCompareFinding);
  return {
    live: liveSide,
    older: olderSide,
    delta: { score },
    match: {
      status,
      trigger: match?.trigger ?? null,
      errorCode,
      matchedAt: match?.matchedAt?.toISOString() ?? null,
      marksMovedAt: match?.marksMovedAt?.toISOString() ?? null,
      inProgress,
      reauditRunning,
      stale,
      retryable,
    },
    blocked,
    groups: pairs ? buildOrderedGroups(olderRows, newerRows, pairs) : null,
    sideBySide: pairs ? null : { older: olderRows, newer: newerRows },
  };
}
