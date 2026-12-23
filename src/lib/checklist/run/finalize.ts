/**
 * Closes the `ChecklistRun` after the runner's domain loop.
 *
 *   - `counts` (+ `byDomain`) from the stored `CheckResult`s;
 *   - `incomplete` = ≥1 CRITICAL / HIGH check CANNOT_EVALUATE;
 *   - judge usage from the session's `stats()` (incremented: a resumed run
 *     adds its own calls to the earlier attempt's);
 *   - `growthFlaggedAt` on the version when the code outgrew the checklist: an
 *     item examined > 1.5 × its compile-time count, or ≥ 20 % more files than
 *     were profiled at compile time;
 *   - `COMPLETED`, `completedAt`, `durationMs`.
 */
import { Prisma, type AuditDomain, type CheckResultStatus } from "@/generated/prisma";
import { needsDoubleVote } from "@/lib/checklist/judge/judge";
import type { ChecklistCounts } from "@/lib/checklist/types";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

import type { ChecklistRunContext, PreparedItem } from "./prepare";

export const GROWTH_ELEMENT_RATIO = 1.5;
export const GROWTH_FILES_RATIO = 1.2;
const RESULTS_TAKE = 1_000;

export type RunCounts = ChecklistCounts & { byDomain: Record<string, ChecklistCounts> };

type ResultRow = { itemId: string; status: CheckResultStatus; elementsExamined: number };

/** Pure: counts, incomplete and the growth signal from the stored results. */
export function summarizeRun(input: {
  items: PreparedItem[];
  results: ResultRow[];
  filesNow: number;
  filesProfiled: number | null;
}): { counts: RunCounts; incomplete: boolean; growth: boolean } {
  const byId = new Map(input.items.map((item) => [item.id, item]));
  const counts: RunCounts = { ...emptyCounts(), byDomain: {} };
  let incomplete = false;
  let growth =
    input.filesProfiled !== null &&
    input.filesProfiled > 0 &&
    input.filesNow >= GROWTH_FILES_RATIO * input.filesProfiled;

  for (const result of input.results) {
    const item = byId.get(result.itemId);
    if (!item) continue;
    const domain: AuditDomain = item.compiledDomain;
    const domainCounts = (counts.byDomain[domain] ??= emptyCounts());
    const key = countKey(result.status);
    counts[key] += 1;
    domainCounts[key] += 1;
    if (result.status === "CANNOT_EVALUATE" && needsDoubleVote(item.severity)) incomplete = true;
    const atCompile = item.elementSource.countAtCompile;
    if (atCompile > 0 && result.elementsExamined > GROWTH_ELEMENT_RATIO * atCompile) growth = true;
  }
  return { counts, incomplete, growth };
}

export async function finalizeChecklistRun(ctx: ChecklistRunContext): Promise<void> {
  const results = await prisma.checkResult.findMany({
    where: { checklistRunId: ctx.checklistRunId },
    select: { itemId: true, status: true, elementsExamined: true },
    take: RESULTS_TAKE,
  });
  const { counts, incomplete, growth } = summarizeRun({
    items: ctx.items,
    results,
    filesNow: ctx.files.length,
    filesProfiled: ctx.compileSummary?.filesProfiled ?? null,
  });
  const stats = ctx.judge.stats();
  const completedAt = new Date();

  await prisma.checklistRun.update({
    where: { id: ctx.checklistRunId },
    data: {
      status: "COMPLETED",
      counts: counts as unknown as Prisma.InputJsonValue,
      incomplete,
      judgeCallsCount: { increment: stats.calls },
      judgeCacheHits: { increment: stats.cacheHits },
      judgeCostUsd: { increment: new Prisma.Decimal(stats.costUsd) },
      completedAt,
      durationMs: completedAt.getTime() - ctx.startedAt.getTime(),
    },
  });
  if (growth) {
    await prisma.checklistVersion.updateMany({
      where: { id: ctx.versionId, growthFlaggedAt: null },
      data: { growthFlaggedAt: completedAt },
    });
  }

  log.info("[ChecklistRun] completed", {
    auditRunId: ctx.auditRunId,
    checklistRunId: ctx.checklistRunId,
    counts: { pass: counts.pass, fail: counts.fail, cannotEvaluate: counts.cannotEvaluate },
    incomplete,
    growth,
    judgeCalls: stats.calls,
    judgeCacheHits: stats.cacheHits,
    judgeBudgetExceeded: stats.budgetExceeded,
  });
}

function emptyCounts(): ChecklistCounts {
  return { pass: 0, fail: 0, notApplicable: 0, cannotEvaluate: 0, skipped: 0 };
}

function countKey(status: CheckResultStatus): keyof ChecklistCounts {
  switch (status) {
    case "PASS":
      return "pass";
    case "FAIL":
      return "fail";
    case "NOT_APPLICABLE":
      return "notApplicable";
    case "CANNOT_EVALUATE":
      return "cannotEvaluate";
    case "SKIPPED":
      return "skipped";
  }
}
