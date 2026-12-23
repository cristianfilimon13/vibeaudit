/**
 * The compiled branch of the runner.
 *
 * The runner calls three functions, and nothing else of this module:
 *   - `prepareChecklistRun(auditRunId, { hasGraph })` after the static analyzers — `null`
 *     keeps today's chain;
 *   - `runCompiledDomain(ctx, prompt)` in place of `runDomain` for a domain in
 *     `run.compiledDomains`;
 *   - `finalizeChecklistRun(ctx)` after the domain loop.
 */
import type { AuditDomain } from "@/generated/prisma";
import { AuditCanceledError, isAuditCanceledError } from "@/lib/audit/cancellation";
import { countElementSource } from "@/lib/checklist/element-source";
import type { CheckEvidenceEntry } from "@/lib/checklist/types";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

import { carryForward } from "./carry-forward";
import { evaluateCompiled, type CompiledEvaluation } from "./evaluate-compiled";
import { evaluateJudged, type ItemEvaluation } from "./evaluate-judged";
import { applyExemptions } from "./exemptions";
import { persistCheckResult, persistCompiledDomain, persistObservations, type RunItem } from "./persist";
import { VERSION_ITEMS_TAKE, type ChecklistRunContext, type PreparedItem } from "./prepare";

export { prepareChecklistRun, type ChecklistRunContext, type PrepareOutcome } from "./prepare";
export { finalizeChecklistRun } from "./finalize";

/**
 * Runs the compiled checks of one domain and writes its COMPILED AuditResult.
 * Items that already have a `CheckResult` (a resumed run) are not run again.
 */
export async function runCompiledDomain(
  ctx: ChecklistRunContext,
  prompt: { id: string; domain: AuditDomain },
  signal?: AbortSignal
): Promise<void> {
  const started = Date.now();
  const items = ctx.items.filter((item) => item.compiledDomain === prompt.domain);
  const written = await prisma.checkResult.findMany({
    where: { checklistRunId: ctx.checklistRunId, itemId: { in: items.map((item) => item.id) } },
    select: { itemId: true },
    take: VERSION_ITEMS_TAKE,
  });
  const done = new Set(written.map((row) => row.itemId));

  for (const item of items) {
    if (done.has(item.id)) continue;
    if (signal?.aborted) throw new AuditCanceledError();
    await runItem(ctx, item);
  }

  await persistCompiledDomain({
    auditRunId: ctx.auditRunId,
    checklistRunId: ctx.checklistRunId,
    prompt,
    checklistVersion: ctx.checklistVersion,
    catalogVersion: ctx.catalogVersion,
    items: new Map<string, RunItem>(items.map((item) => [item.id, item])),
    durationMs: Date.now() - started,
  });
}

async function runItem(ctx: ChecklistRunContext, item: PreparedItem): Promise<void> {
  const started = Date.now();
  if (item.disposition === "not_applicable" || item.disposition === "skipped") {
    await persistCheckResult({
      checklistRunId: ctx.checklistRunId,
      itemId: item.id,
      status: item.disposition === "not_applicable" ? "NOT_APPLICABLE" : "SKIPPED",
      reason: null,
      elementsExamined: 0,
      elementsExpected: null,
      elementsFailed: 0,
      coverageFlag: false,
      carriedFailFromRunId: null,
      evidence: [],
      durationMs: 0,
    });
    return;
  }

  let evaluation: ItemEvaluation;
  try {
    evaluation = await evaluateItem(ctx, item);
  } catch (error) {
    if (isAuditCanceledError(error)) throw error;
    // One broken check never breaks the others: it is ENGINE_ERROR on its own.
    log.error("[ChecklistRun] check failed to evaluate", {
      auditRunId: ctx.auditRunId,
      checkKey: item.checkKey,
      error: error instanceof Error ? error.message : String(error),
    });
    evaluation = engineError();
  }

  const carried = carryForward(item.checkKey, evaluation.status, ctx.previousFails);
  const entries = applyExemptions(
    [...(carried?.elements ?? []), ...evaluation.entries],
    ctx.exemptions.get(item.checkKey),
    { now: ctx.now, reconfirm: item.disposition === "run_reconfirm" }
  );

  await persistCheckResult({
    checklistRunId: ctx.checklistRunId,
    itemId: item.id,
    status: evaluation.status,
    reason: evaluation.reason,
    elementsExamined: evaluation.elementsExamined,
    elementsExpected: evaluation.elementsExpected,
    elementsFailed: evaluation.elementsFailed,
    coverageFlag: evaluation.coverageFlag,
    carriedFailFromRunId: carried?.auditRunId ?? null,
    evidence: entries,
    durationMs: Date.now() - started,
  });
  await persistObservations({
    checklistRunId: ctx.checklistRunId,
    itemId: item.id,
    domain: item.domain,
    observations: evaluation.observations,
  });
}

async function evaluateItem(ctx: ChecklistRunContext, item: PreparedItem): Promise<ItemEvaluation> {
  const excluded = ctx.excludedItems.get(item.id);
  if (excluded !== undefined) {
    log.warn("[ChecklistRun] check left out of the scan", {
      auditRunId: ctx.auditRunId,
      checkKey: item.checkKey,
      reason: excluded,
    });
    return engineError();
  }

  const expected = await countElementSource(item.elementSource, {
    repoPath: ctx.repoPath,
    files: ctx.files,
    graphDbPath: ctx.graphDbPath,
  });
  const inventory = item.inventoryRuleId ? (ctx.matchesByRule.get(item.inventoryRuleId) ?? []) : [];

  if (item.class === "COMPILED") {
    const violations = item.violationRuleId ? (ctx.matchesByRule.get(item.violationRuleId) ?? []) : [];
    return fromCompiled(evaluateCompiled({ inventory, violations, expected, fileIssues: ctx.fileIssues }));
  }

  return evaluateJudged({
    item: {
      checkKey: item.checkKey,
      class: item.class,
      severity: item.severity,
      criterion: item.criterion,
      question: item.question,
      contentHash: item.contentHash,
    },
    inventory,
    expected,
    fileIssues: ctx.fileIssues,
    repoPath: ctx.repoPath,
    lines: ctx.lines,
    session: ctx.judge,
  });
}

function fromCompiled(evaluation: CompiledEvaluation): ItemEvaluation {
  const entries: CheckEvidenceEntry[] = evaluation.elements.map((element) => ({
    elementKey: element.elementKey,
    filePath: element.filePath,
    lineNumber: element.lineNumber,
    snippet: element.snippet,
    verdict: element.verdict,
    exempt: false,
  }));
  return {
    status: evaluation.status,
    reason: evaluation.reason,
    elementsExamined: evaluation.elementsExamined,
    elementsFailed: evaluation.elementsFailed,
    elementsExpected: evaluation.elementsExpected,
    coverageFlag: evaluation.coverageFlag,
    entries,
    observations: [],
  };
}

function engineError(): ItemEvaluation {
  return {
    status: "CANNOT_EVALUATE",
    reason: "ENGINE_ERROR",
    elementsExamined: 0,
    elementsFailed: 0,
    elementsExpected: null,
    coverageFlag: false,
    entries: [],
    observations: [],
  };
}
