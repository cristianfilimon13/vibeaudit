/**
 * The run-level setup of the compiled branch, called by the runner after the
 * static analyzers.
 *
 * `null` when the run has no compiled domain — today's chain, untouched: one
 * read of `compiledDomains`, nothing else. Otherwise it loads the APPROVED
 * version, pins the Opengrep binary, runs the ONE scan of the run, builds the
 * manifest and writes the `ChecklistRun` row (RUNNING). Setup failures fail the
 * run on `CHECKS`:
 *   - no approved version, or the binary is not the pinned build → no
 *     `ChecklistRun` row (there is no engine to describe);
 *   - the scan itself fails (output too large, timeout, crash, 0 files read) →
 *     `ChecklistRun.FAILED` + `ENGINE_ERROR` on every runnable item.
 * A `continueRun` reuses the existing `ChecklistRun` and the cached scan.
 */
import { createHash } from "node:crypto";

import { Prisma, type AuditDomain } from "@/generated/prisma";
import { resolveClaudeKeyForRun, type ClaudeKeySource } from "@/lib/audit/anthropic-key";
import { resolveAuditBackend } from "@/lib/audit/backend";
import { isAuditCanceledError } from "@/lib/audit/cancellation";
import { listRepoFiles } from "@/lib/audit/context-builder";
import { resolveRunModel } from "@/lib/audit/cli-settings";
import { isAnthropicKeyEngine } from "@/lib/audit/engine-helpers";
import { publicFailureNote, publicFailureText, type PublicFailureText } from "@/lib/audit/failure-text";
import { normalizePath } from "@/lib/audit/lineage/key";
import { branchOfRun } from "@/lib/audit/run-branch";
import { transitionRun } from "@/lib/audit/run-transitions";
import { getGraphStoreDbPath } from "@/lib/audit/graph/paths";
import { allowedCategoriesFor } from "@/lib/audit/taxonomy";
import { computeCodeRef } from "@/lib/checklist/code-ref";
import { createJudgeSession, judgeModelKey, type JudgeSession } from "@/lib/checklist/judge/judge";
import { JUDGE_PROMPT_VERSION } from "@/lib/checklist/judge/prompts";
import {
  OpengrepBinaryError,
  OpengrepOutputTooLargeError,
  OpengrepScanError,
  OpengrepTimeoutError,
  verifyOpengrepBinary,
  type OpengrepMatch,
  type OpengrepScanOutput,
} from "@/lib/checklist/opengrep/run";
import type { ChecklistCounts, CompileSummary, ElementSource, ScanManifest } from "@/lib/checklist/types";
import { validateEnv } from "@/lib/env";
import { resolveLocalPath } from "@/lib/github/repo-manager";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

import { loadPreviousFails, type PreviousFailIndex } from "./carry-forward";
import type { FileIssue, ResolvedMatch } from "./evaluate-compiled";
import { isRunnable, itemDisposition, loadElementExemptions, type ExemptionIndex, type ItemDisposition } from "./exemptions";
import { buildScanManifest, MANIFEST_SELECTOR_VERSION, type SuppressionMarker } from "./manifest";
import { persistCheckResult, type RunItem } from "./persist";
import { buildScanPlan, RepoLines, resolveMatches, runChecklistScan } from "./scan";

const RUNNER = { worker: "ChecklistRun" } as const;
/** Far above a real checklist (the catalog has dozens of entries per domain). */
export const VERSION_ITEMS_TAKE = 1_000;

export type PreparedItem = RunItem & {
  question: string | null;
  ruleYaml: string | null;
  inventoryRuleId: string | null;
  violationRuleId: string | null;
  elementSource: ElementSource;
  contentHash: string;
  disposition: ItemDisposition;
  /** The compiled domain of this run the item reports under. */
  compiledDomain: AuditDomain;
};

export type ChecklistRunContext = {
  status: "ready";
  auditRunId: string;
  projectId: string;
  checklistRunId: string;
  startedAt: Date;
  now: Date;
  versionId: string;
  checklistVersion: number;
  catalogVersion: number;
  compileSummary: CompileSummary | null;
  compiledDomains: Set<AuditDomain>;
  items: PreparedItem[];
  repoPath: string;
  files: string[];
  /** The run's graph store, or null when the run has no graph: the store on disk can be stale then. */
  graphDbPath: string | null;
  /** Item id → why its rules could not join the scan (ENGINE_ERROR on its own). */
  excludedItems: Map<string, string>;
  /** Rule id → its resolved matches. */
  matchesByRule: Map<string, ResolvedMatch[]>;
  fileIssues: Map<string, FileIssue>;
  lines: RepoLines;
  judge: JudgeSession;
  exemptions: ExemptionIndex;
  previousFails: PreviousFailIndex;
};

export type PrepareOutcome = null | { status: "failed" } | ChecklistRunContext;

/** True when `itemDomain` reports under the run's compiled `domain`. */
export function itemBelongsTo(itemDomain: AuditDomain, domain: AuditDomain): boolean {
  return itemDomain === domain || allowedCategoriesFor(domain).includes(itemDomain);
}

export async function prepareChecklistRun(
  auditRunId: string,
  options: { hasGraph: boolean }
): Promise<PrepareOutcome> {
  const run = await prisma.auditRun.findUnique({
    where: { id: auditRunId },
    select: {
      id: true,
      compiledDomains: true,
      engine: true,
      engineModel: true,
      keySource: true,
      branch: true,
      project: {
        select: { id: true, userId: true, useByok: true, repoType: true, repoPath: true, branch: true },
      },
    },
  });
  if (!run) throw new Error(`Audit run ${auditRunId} not found`);
  if (run.compiledDomains.length === 0) return null;

  const { project } = run;
  const compiledDomains = new Set<AuditDomain>(run.compiledDomains);
  const now = new Date();

  const version = await prisma.checklistVersion.findFirst({
    where: { projectId: project.id, status: "APPROVED", deletedAt: null },
    select: {
      id: true,
      version: true,
      catalogVersion: true,
      compileSummary: true,
      items: { orderBy: { position: "asc" }, take: VERSION_ITEMS_TAKE },
      deviations: {
        select: { itemId: true, kind: true, expiresAt: true, createdAt: true },
        take: VERSION_ITEMS_TAKE,
      },
    },
  });
  if (!version) {
    return failRun(auditRunId, publicFailureNote("No approved checklist for the compiled domains."));
  }

  let binary: { version: string; sha256: string };
  try {
    binary = await verifyOpengrepBinary();
  } catch (error) {
    if (!(error instanceof OpengrepBinaryError)) throw error;
    return failRun(auditRunId, publicFailureText(error, {
      phase: "checklist", runId: auditRunId, projectId: project.id,
    }));
  }

  const items: PreparedItem[] = [];
  for (const item of version.items) {
    const compiledDomain = [...compiledDomains].find((domain) => itemBelongsTo(item.domain, domain));
    if (!compiledDomain) continue;
    items.push({
      id: item.id,
      checkKey: item.checkKey,
      domain: item.domain,
      intent: item.intent,
      criterion: item.criterion,
      severity: item.severity,
      class: item.class,
      standardRefs: item.standardRefs,
      position: item.position,
      question: item.question,
      ruleYaml: item.ruleYaml,
      inventoryRuleId: item.inventoryRuleId,
      violationRuleId: item.violationRuleId,
      elementSource: item.elementSource as unknown as ElementSource,
      contentHash: item.contentHash,
      disposition: itemDisposition(item, version.deviations, now),
      compiledDomain,
    });
  }
  const runnable = items.filter((item) => isRunnable(item.disposition));

  const repoPath = resolveLocalPath(project);
  const files = await listRepoFiles(repoPath);
  const { codeRef, codeRefKind } = await computeCodeRef(repoPath, files);
  const plan = buildScanPlan(runnable);

  const { engine } = await resolveAuditBackend(run.engine, { allowMissingApiKey: project.useByok });
  const model = (await resolveRunModel(engine, run.engineModel)) ?? undefined;
  const keyConfig = await resolveJudgeKey(run, auditRunId, engine);
  const judge = createJudgeSession({
    projectId: project.id,
    engine,
    model,
    repoPath,
    keyConfig,
    budgetUsd: validateEnv().CHECKLIST_JUDGE_BUDGET_USD,
    cacheDisabled: validateEnv().CHECKLIST_JUDGE_CACHE_DISABLED,
  });

  const existing = await prisma.checklistRun.findUnique({
    where: { auditRunId },
    select: { id: true, startedAt: true },
  });
  const rowBase = {
    auditRunId,
    versionId: version.id,
    engineName: "opengrep",
    engineVersion: binary.version,
    engineBinarySha256: binary.sha256,
    rulesetHash: rulesetHash(runnable),
    catalogVersion: version.catalogVersion,
    checklistVersion: version.version,
    codeRef,
    codeRefKind,
    judgeModel: judgeModelKey(engine, model),
    judgePromptVersion: JUDGE_PROMPT_VERSION,
    counts: emptyCounts() as unknown as Prisma.InputJsonValue,
  };

  let output: OpengrepScanOutput;
  if (plan.rulesYaml === "") {
    output = { version: binary.version, matches: [], scannedPaths: [], errors: [] };
  } else {
    try {
      output = (await runChecklistScan({ auditRunId, repoPath, codeRef, rulesYaml: plan.rulesYaml })).output;
    } catch (error) {
      if (isAuditCanceledError(error) || !isScanEngineError(error)) throw error;
      const message = publicFailureText(error, { phase: "checklist", runId: auditRunId, projectId: project.id });
      return failScan({ auditRunId, existingId: existing?.id ?? null, rowBase, items, message, now });
    }
  }

  const { manifest, fileIssues, suppressionMarkers } = await buildScanManifest({
    repoPath,
    files,
    languages: plan.languages,
    scannedPaths: output.scannedPaths,
    errors: output.errors,
  });
  if (plan.rulesYaml !== "" && manifest.filesExpected > 0 && output.scannedPaths.length === 0) {
    return failScan({
      auditRunId,
      existingId: existing?.id ?? null,
      rowBase,
      items,
      message: publicFailureNote(`Opengrep exited cleanly but scanned 0 of ${manifest.filesExpected} expected files`),
      now,
    });
  }

  let checklistRunId: string;
  let startedAt: Date;
  if (existing) {
    checklistRunId = existing.id;
    startedAt = existing.startedAt ?? now;
  } else {
    const created = await prisma.checklistRun.create({
      data: {
        ...rowBase,
        status: "RUNNING",
        scanManifest: manifest as unknown as Prisma.InputJsonValue,
        suppressionMarkers: suppressionMarkers as unknown as Prisma.InputJsonValue,
        startedAt: now,
      },
      select: { id: true },
    });
    checklistRunId = created.id;
    startedAt = now;
  }

  const lines = new RepoLines(repoPath);
  const matchesByRule = new Map<string, ResolvedMatch[]>();
  for (const [ruleId, matches] of groupMatches(output.matches, new Set(files))) {
    matchesByRule.set(ruleId, await resolveMatches(matches, lines, fileIssues));
  }
  const [exemptions, previousFails] = await Promise.all([
    loadElementExemptions(project.id, runnable.map((item) => item.checkKey)),
    loadPreviousFails({ project, auditRunId, branch: branchOfRun(run, project) }),
  ]);

  log.info("[ChecklistRun] prepared", {
    auditRunId,
    checklistRunId,
    version: version.version,
    items: items.length,
    runnable: runnable.length,
    matches: output.matches.length,
    filesScanned: manifest.filesScanned,
    filesExpected: manifest.filesExpected,
    suppressionMarkers: suppressionMarkers.length,
  });

  return {
    status: "ready",
    auditRunId,
    projectId: project.id,
    checklistRunId,
    startedAt,
    now,
    versionId: version.id,
    checklistVersion: version.version,
    catalogVersion: version.catalogVersion,
    compileSummary: (version.compileSummary as unknown as CompileSummary | null) ?? null,
    compiledDomains,
    items,
    repoPath,
    files,
    graphDbPath: options.hasGraph ? getGraphStoreDbPath(project.id) : null,
    excludedItems: plan.excluded,
    matchesByRule,
    fileIssues,
    lines,
    judge,
    exemptions,
    previousFails,
  };
}

/** sha256 over the runnable items' `contentHash`, in `position` order. */
export function rulesetHash(items: Array<{ contentHash: string; position: number }>): string {
  const hash = createHash("sha256");
  for (const item of [...items].sort((a, b) => a.position - b.position)) hash.update(item.contentHash + "\n");
  return hash.digest("hex");
}

export function emptyCounts(): ChecklistCounts & { byDomain: Record<string, ChecklistCounts> } {
  return { pass: 0, fail: 0, notApplicable: 0, cannotEvaluate: 0, skipped: 0, byDomain: {} };
}

function isScanEngineError(
  error: unknown
): error is OpengrepOutputTooLargeError | OpengrepTimeoutError | OpengrepScanError | OpengrepBinaryError {
  return (
    error instanceof OpengrepOutputTooLargeError ||
    error instanceof OpengrepTimeoutError ||
    error instanceof OpengrepScanError ||
    error instanceof OpengrepBinaryError
  );
}

async function resolveJudgeKey(
  run: { keySource: string | null; project: { id: string; userId: string; useByok: boolean } },
  auditRunId: string,
  engine: Parameters<typeof isAnthropicKeyEngine>[0]
): Promise<{ keySource: ClaudeKeySource; apiKey?: string }> {
  if (!isAnthropicKeyEngine(engine)) return { keySource: "managed" };
  try {
    const key = await resolveClaudeKeyForRun(run);
    return { keySource: key.source, apiKey: key.apiKey };
  } catch (error) {
    // Same stance as the refinement reviewer: a BYOK key gone missing must not
    // fall back to managed credit. The judge then fails its calls, and the
    // elements are CANNOT_EVALUATE / JUDGE_ERROR — never PASS.
    log.warn("[ChecklistRun] BYOK key resolution failed; judged checks cannot be evaluated", {
      auditRunId,
      reason: error instanceof Error ? error.message : String(error),
    });
    return { keySource: "byok" };
  }
}

export function groupMatches(
  matches: OpengrepMatch[],
  files: ReadonlySet<string>
): Map<string, OpengrepMatch[]> {
  const byRule = new Map<string, OpengrepMatch[]>();
  for (const match of matches) {
    // resolveMatches normalizes before reading. A walker name must still name the same file then.
    if (!files.has(match.path) || normalizePath(match.path) !== match.path) continue;
    const list = byRule.get(match.ruleId) ?? [];
    list.push(match);
    byRule.set(match.ruleId, list);
  }
  return byRule;
}

async function failRun(auditRunId: string, message: PublicFailureText): Promise<{ status: "failed" }> {
  log.error("[ChecklistRun] setup failed — failing the run on CHECKS", { auditRunId, error: message });
  await transitionRun(auditRunId, "FAILED", RUNNER, {
    failedPhase: "CHECKS",
    errorMessage: message,
    completedAt: new Date(),
  });
  return { status: "failed" };
}

/**
 * The scan could not produce a report: the ChecklistRun is FAILED, every
 * runnable item is ENGINE_ERROR (the others keep their disposition), and the
 * run fails on CHECKS.
 */
async function failScan(input: {
  auditRunId: string;
  existingId: string | null;
  rowBase: Omit<Prisma.ChecklistRunUncheckedCreateInput, "status" | "scanManifest" | "errorMessage">;
  items: PreparedItem[];
  message: PublicFailureText;
  now: Date;
}): Promise<{ status: "failed" }> {
  const emptyManifest: ScanManifest = {
    selectorVersion: MANIFEST_SELECTOR_VERSION,
    filesExpected: 0,
    filesScanned: 0,
    skipped: [],
    errors: [],
  };
  const noMarkers: SuppressionMarker[] = [];
  const checklistRunId = input.existingId
    ? (
        await prisma.checklistRun.update({
          where: { id: input.existingId },
          data: { status: "FAILED", errorMessage: input.message, completedAt: new Date() },
          select: { id: true },
        })
      ).id
    : (
        await prisma.checklistRun.create({
          data: {
            ...input.rowBase,
            status: "FAILED",
            errorMessage: input.message,
            scanManifest: emptyManifest as unknown as Prisma.InputJsonValue,
            suppressionMarkers: noMarkers as unknown as Prisma.InputJsonValue,
            startedAt: input.now,
            completedAt: new Date(),
          },
          select: { id: true },
        })
      ).id;

  const written = await prisma.checkResult.findMany({
    where: { checklistRunId },
    select: { itemId: true },
    take: VERSION_ITEMS_TAKE,
  });
  const done = new Set(written.map((row) => row.itemId));
  for (const item of input.items) {
    if (done.has(item.id)) continue;
    const runnable = isRunnable(item.disposition);
    await persistCheckResult({
      checklistRunId,
      itemId: item.id,
      status: runnable ? "CANNOT_EVALUATE" : item.disposition === "not_applicable" ? "NOT_APPLICABLE" : "SKIPPED",
      reason: runnable ? "ENGINE_ERROR" : null,
      elementsExamined: 0,
      elementsExpected: null,
      elementsFailed: 0,
      coverageFlag: false,
      carriedFailFromRunId: null,
      evidence: [],
      durationMs: null,
    });
  }
  return failRun(input.auditRunId, input.message);
}
