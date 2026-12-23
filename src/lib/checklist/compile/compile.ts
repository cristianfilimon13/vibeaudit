/**
 * Compiling a project's checklist.
 *
 * For each catalog entry (and each project invariant) of the requested
 * domains:
 *   1. one `sendQualityPrompt` call with the deterministic profile;
 *   2. `validateCandidate` on the answer; up to 3 attempts, each carrying the
 *      validator's feedback into the next prompt;
 *   3. after 3 failures the check drops a class, visibly: a valid inventory
 *      rule → PARTIAL; nothing valid → JUDGED with the catalog's
 *      `fallbackQuestion`. `compileOutcome = DOWNGRADED`, flag DOWNGRADED.
 *      Only an entry without a valid element source ends FAILED (disabled).
 * A soft cost budget (`CHECKLIST_COMPILE_BUDGET_USD`, like `ReviewerBudget`)
 * bounds the session; past it, the remaining entries become JUDGED with flag
 * BUDGET, without an LLM call. Mutants run on ONE trial copy per session,
 * disposed in `finally`.
 *
 * With a `projectId` the result is a DRAFT `ChecklistVersion` (persist-draft);
 * without one (`--dry-run`) nothing is written and `versionId` is null.
 */
import { randomUUID } from "node:crypto";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import {
  Prisma,
  type AuditDomain,
  type CheckClass,
  type CheckCompileOutcome,
  type ChecklistItem,
  type ChecklistItemOrigin,
  type FindingSeverity,
} from "@/generated/prisma";
import type { AuditEngine } from "@/lib/audit/backend";
import { listRepoFiles } from "@/lib/audit/context-builder";
import { isAnthropicKeyEngine, isCliEngine } from "@/lib/audit/engine-helpers";
import { getGraphStoreDbPath } from "@/lib/audit/graph/paths";
import { getQualityModel } from "@/lib/audit/models";
import { sendQualityPrompt } from "@/lib/audit/quality-llm";
import { ReviewerBudget } from "@/lib/audit/refinement/reviewer/budget";
import type { ReviewerKeyConfig } from "@/lib/audit/refinement/reviewer/client";
import { redactSecrets } from "@/lib/audit/secret-redaction";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { estimateCost } from "@/lib/usage/pricing";

import { computeCodeRef } from "../code-ref";
import { computeItemContentHash } from "../content-hash";
import { countElementSource } from "../element-source";
import type {
  ChecklistTrigger,
  CompileFlag,
  CompileSummary,
  ElementSource,
  TestCase,
  TrialResult,
} from "../types";
import { extractInvariants } from "./invariants";
import {
  copyBaseItems,
  createDraftVersion,
  finalizeDraftVersion,
  findApprovedVersionId,
  loadResumableDraft,
  loadVersionItems,
  loadVersionMeta,
  refreshDraftOrigin,
  writeDraftItem,
} from "./persist-draft";
import { buildProjectProfile, hintGlobs, type ProjectProfile } from "./profile";
import {
  buildCompileSystemPrompt,
  buildCompileUserPrompt,
  parseCompileAnswer,
  type CompileAnswer,
  type CompilePromptEntry,
} from "./prompts";
import { createTrialCopy } from "./trial-copy";
import { validateCandidate, type CompileCandidate, type ValidationContext, type ValidationResult } from "./validator";

// ---------------------------------------------------------------------------
// Compile input and result
// ---------------------------------------------------------------------------

export type CompileChecklistInput = {
  projectId: string | null;
  repoPath: string;
  domains: AuditDomain[];
  engine: AuditEngine;
  model?: string;
  keyConfig?: ReviewerKeyConfig;
  trigger: ChecklistTrigger;
  scope?: string[];
  versionId?: string;
  falsePositive?: { checkKey: string; elementKey: string };
  onProgress?: (done: number, total: number) => void;
};

export type CompileChecklistResult = {
  versionId: string | null;
  items: CompiledItemDraft[];
  summary: CompileSummary;
};

/** One compile attempt, as the validator (or the parser) judged it. */
export type CompileAttemptLog = {
  attempt: number;
  rejectedBy: ValidationResult["rejectedBy"] | "UNPARSEABLE" | "LLM_ERROR";
  feedback: string;
};

/**
 * One compiled check: the data of one `ChecklistItem` row (minus ids and
 * timestamps), plus how it was compiled. Plain JSON: the CLI writes it as is.
 */
export type CompiledItemDraft = {
  checkKey: string;
  origin: ChecklistItemOrigin;
  catalogId: string | null;
  catalogVersion: number | null;
  domain: AuditDomain;
  intent: string;
  criterion: string;
  severity: FindingSeverity;
  class: CheckClass;
  standardRefs: string[];
  sourceCitation: { file: string; line: number; quote: string } | null;
  ruleYaml: string | null;
  inventoryRuleId: string | null;
  violationRuleId: string | null;
  question: string | null;
  elementSource: ElementSource;
  testCases: TestCase[];
  compileOutcome: CheckCompileOutcome;
  compileAttempts: number;
  compileFlags: CompileFlag[];
  trialResult: TrialResult | null;
  enabled: boolean;
  contentHash: string;
  position: number;
  /**
   * The LLM attempts of THIS compile (`attempt` 1–3; 0 = the JUDGED fallback's
   * own validation). Empty for an item copied or resumed from the DB.
   */
  attempts: CompileAttemptLog[];
  /** Set when the item was copied unchanged from the base version (recompile). */
  copiedFromItemId: string | null;
};

// ---------------------------------------------------------------------------
// Internal shapes
// ---------------------------------------------------------------------------

/** What one compile step works from: a catalog entry, an invariant, or a base item. */
export type CompileEntry = CompilePromptEntry & {
  catalogId: string | null;
  catalogVersion: number | null;
  bindingSpec: unknown;
};

export type LlmOutcome =
  | { kind: "answer"; content: string }
  | { kind: "budget" }
  | { kind: "error"; message: string };

/** The session's LLM: routing, budget and cost in one place. */
export type CompileLlm = {
  call(systemPrompt: string, userPrompt: string, label: string): Promise<LlmOutcome>;
  costUsd(): Prisma.Decimal;
  budgetHit(): boolean;
};

export const COMPILE_MAX_ATTEMPTS = 3;
export const COMPILE_API_TIMEOUT_MS = 120_000;
export const COMPILE_CLI_TIMEOUT_MS = 180_000;
export const COMPILE_CLI_TOOLS = ["Read", "Grep", "Glob"];
/** Turns for the CLI path: the model may read a few files before it answers. */
const COMPILE_CLI_MAX_TURNS = 8;
/** Pre-flight output estimate per call, for the budget claim. */
const ESTIMATED_OUTPUT_TOKENS = 1_500;
const MAX_CATALOG_ENTRIES = 500;
const FEEDBACK_LOG_MAX_CHARS = 2_000;
const FULL_SCOPE_TRIGGERS: ChecklistTrigger[] = ["initial", "catalog_upgrade", "manual"];

type Session = {
  input: CompileChecklistInput;
  profile: ProjectProfile;
  ctx: ValidationContext;
  llm: CompileLlm;
  systemPrompt: string;
  extraCleanCases: Map<string, TestCase[]>;
};

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function compileChecklist(input: CompileChecklistInput): Promise<CompileChecklistResult> {
  if (input.domains.length === 0) throw new Error("compileChecklist: at least one domain is required");
  if (input.projectId === null && (input.trigger !== "initial" || input.versionId || input.falsePositive)) {
    throw new Error("compileChecklist: a recompile, a resume or a false positive needs a projectId");
  }

  const files = await listRepoFiles(input.repoPath);
  const { codeRef, codeRefKind } = await computeCodeRef(input.repoPath, files);
  const compileModel = input.model ?? (isAnthropicKeyEngine(input.engine) ? getQualityModel() : null);

  // --- The version row (persisted mode) and the plan ---------------------------
  const resumed = input.projectId && input.versionId ? await loadResumableDraft(input.versionId, input.projectId) : null;
  const trigger = (resumed?.trigger as ChecklistTrigger | undefined) ?? input.trigger;
  const fullScope = FULL_SCOPE_TRIGGERS.includes(trigger);
  const scope = resumed ? resumed.triggerScope : fullScope ? [] : [...new Set(input.scope ?? [])];
  const baseVersionId = resumed
    ? resumed.baseVersionId
    : input.projectId
      ? await findApprovedVersionId(input.projectId)
      : null;
  const base = baseVersionId ? await loadVersionMeta(baseVersionId) : null;
  if (!fullScope && !base) throw new Error(`compileChecklist: trigger "${trigger}" needs an APPROVED base version`);
  if (!fullScope && scope.length === 0) throw new Error(`compileChecklist: trigger "${trigger}" needs a non-empty scope`);

  const baseItems = base ? await loadVersionItems(base.id) : [];
  const catalogVersion = resumed?.catalogVersion ?? (fullScope ? await latestCatalogVersion(input.domains) : base!.catalogVersion);
  const entries = fullScope
    ? await loadCatalogEntries(catalogVersion, input.domains)
    : await scopedEntries(scope, baseItems);

  // A dry run has no project, so no graph store: no profile symbols, no graph counts.
  const graphDbPath = input.projectId ? getGraphStoreDbPath(input.projectId) : null;
  const profile = await buildProjectProfile(
    input.repoPath,
    entries.map((entry) => ({ checkKey: entry.checkKey, bindingSpec: entry.bindingSpec })),
    { graphDbPath }
  );

  let versionId: string | null = null;
  let previousCostUsd = new Prisma.Decimal(0);
  if (input.projectId) {
    const origin = { codeRef, codeRefKind, compileEngine: input.engine, compileModel };
    if (resumed) {
      versionId = resumed.id;
      previousCostUsd = resumed.compileCostUsd;
      if ((await loadVersionItems(resumed.id)).length === 0) await refreshDraftOrigin(resumed.id, origin);
    } else {
      const row = await createDraftVersion({
        projectId: input.projectId,
        catalogVersion,
        baseVersionId: base?.id ?? null,
        trigger,
        triggerScope: scope,
        ...origin,
      });
      versionId = row.id;
    }
  }

  const scopeSet = new Set(scope);
  const copiedKeys = new Set(fullScope ? [] : baseItems.filter((item) => !scopeSet.has(item.checkKey)).map((item) => item.checkKey));
  if (versionId && base && copiedKeys.size > 0) {
    const present = new Set((await loadVersionItems(versionId)).map((item) => item.checkKey));
    if (![...copiedKeys].every((key) => present.has(key))) {
      await copyBaseItems({ baseVersionId: base.id, versionId, skipCheckKeys: new Set([...scopeSet, ...present]) });
    }
  }

  const extraCleanCases = new Map<string, TestCase[]>();
  if (input.falsePositive) {
    extraCleanCases.set(input.falsePositive.checkKey, [falsePositiveCase(input.falsePositive, baseItems)]);
  }

  // --- Compile ----------------------------------------------------------------
  const llm = createCompileLlm(input);
  const trial = await createTrialCopy(input.repoPath, files, versionId ?? `dry-run-${randomUUID()}`);
  const compiled: CompiledItemDraft[] = [];
  try {
    const session: Session = {
      input,
      profile,
      ctx: { repoPath: input.repoPath, trialDir: trial.dir, files, graphDbPath },
      llm,
      systemPrompt: buildCompileSystemPrompt(input.engine === "claude_cli"),
      extraCleanCases,
    };

    const plan = [...entries];
    if (fullScope) {
      const invariants = await extractInvariants({ profile, domains: input.domains, llm });
      plan.push(...invariants.entries.sort((a, b) => compare(a.checkKey, b.checkKey)));
    }
    const positions = positionsFor(plan, fullScope, baseItems);
    const written = versionId ? new Set((await loadVersionItems(versionId)).map((item) => item.checkKey)) : new Set<string>();
    const todo = plan.filter((entry) => !written.has(entry.checkKey));

    let done = plan.length - todo.length;
    input.onProgress?.(done, plan.length);
    for (const entry of todo) {
      const draft = { ...(await compileEntry(entry, session)), position: positions.get(entry.checkKey) ?? 0 };
      if (versionId) await writeDraftItem(versionId, draft);
      compiled.push(draft);
      done += 1;
      input.onProgress?.(done, plan.length);
    }
  } finally {
    await trial.dispose();
  }

  // --- Summary ----------------------------------------------------------------
  const items = versionId
    ? (await loadVersionItems(versionId)).map((row) =>
        compiled.find((draft) => draft.checkKey === row.checkKey) ?? rowToDraft(row, copiedKeys.has(row.checkKey), baseItems)
      )
    : compiled.sort((a, b) => a.position - b.position);
  const costUsd = previousCostUsd.plus(llm.costUsd());
  const summary = buildSummary(items, { profile, budgetHit: llm.budgetHit(), costUsd });
  if (versionId) await finalizeDraftVersion(versionId, summary, costUsd);

  log.info("[Checklist] compile finished", {
    projectId: input.projectId,
    versionId,
    trigger,
    engine: input.engine,
    items: summary.items,
    compiled: summary.compiled,
    partial: summary.partial,
    judged: summary.judged,
    failed: summary.failed,
    budgetHit: summary.budgetHit,
    costUsd: summary.costUsd,
  });
  return { versionId, items, summary };
}

// ---------------------------------------------------------------------------
// One entry
// ---------------------------------------------------------------------------

async function compileEntry(entry: CompileEntry, session: Session): Promise<CompiledItemDraft> {
  const cleanCases = session.extraCleanCases.get(entry.checkKey) ?? [];
  const focusFiles = session.profile.hintFiles[entry.checkKey] ?? [];

  // A catalog entry whose hints bind no file: nothing for a rule to anchor on.
  if (entry.origin === "CATALOG" && focusFiles.length === 0) {
    return judgedFallback(entry, session, { kind: "none", countAtCompile: 0 }, [], cleanCases, []);
  }
  if (session.llm.budgetHit()) {
    return judgedFallback(entry, session, await fallbackElementSource(entry, session), [], cleanCases, ["BUDGET"]);
  }

  const attempts: CompileAttemptLog[] = [];
  let feedback: string | null = null;
  let previousAnswer: string | null = null;
  let bestInventory: { candidate: CompileCandidate; result: ValidationResult } | null = null;
  let bestSource: ElementSource | null = null;
  const extraFlags: CompileFlag[] = [];

  for (let attempt = 1; attempt <= COMPILE_MAX_ATTEMPTS; attempt += 1) {
    const userPrompt = buildCompileUserPrompt({
      entry,
      profile: session.profile,
      focusFiles,
      attempt,
      previousAnswer,
      previousFeedback: feedback,
      cleanElements: cleanCases.map((c) => ({ file: c.file, elementKey: c.elementKey })),
    });
    const outcome = await session.llm.call(session.systemPrompt, userPrompt, entry.checkKey);
    if (outcome.kind === "budget") {
      extraFlags.push("BUDGET");
      break;
    }
    if (outcome.kind === "error") {
      attempts.push({ attempt, rejectedBy: "LLM_ERROR", feedback: outcome.message });
      continue;
    }

    previousAnswer = outcome.content;
    const parsed = parseCompileAnswer(outcome.content);
    if (!parsed.ok) {
      feedback = `Your answer was rejected before validation: ${parsed.reason}. Return one JSON object with the seven keys of the contract.`;
      attempts.push({ attempt, rejectedBy: "UNPARSEABLE", feedback });
      continue;
    }

    const candidate = await toCandidate(entry, parsed.value, cleanCases, session.ctx);
    const result = await validateCandidate(candidate, session.ctx);
    attempts.push({ attempt, rejectedBy: result.rejectedBy, feedback: result.feedback });
    if (result.ok) {
      return buildDraft(entry, {
        class: candidate.class,
        ruleYaml: candidate.ruleYaml,
        inventoryRuleId: result.inventoryRuleId,
        violationRuleId: result.violationRuleId,
        question: candidate.question ?? (candidate.class === "COMPILED" ? null : entry.fallbackQuestion),
        elementSource: candidate.elementSource,
        testCases: result.testCases,
        compileOutcome: "COMPILED",
        flags: result.flags,
        trialResult: result.trialResult,
        enabled: true,
        attempts,
      });
    }
    if (result.inventoryValid) bestInventory = { candidate, result };
    if (candidate.elementSource.countAtCompile > 0) bestSource = candidate.elementSource;
    feedback = result.feedback;
  }

  // Downgrade, visibly.
  if (bestInventory?.candidate.ruleYaml && bestInventory.result.inventoryRuleId) {
    const { candidate, result } = bestInventory;
    return buildDraft(entry, {
      class: "PARTIAL",
      ruleYaml: inventoryOnly(candidate.ruleYaml!, result.inventoryRuleId!),
      inventoryRuleId: result.inventoryRuleId,
      violationRuleId: null,
      question: candidate.question ?? entry.fallbackQuestion,
      elementSource: candidate.elementSource,
      testCases: cleanCases,
      compileOutcome: "DOWNGRADED",
      flags: [...result.flags.filter((flag) => flag !== "MUTANT_NOT_DETECTED"), ...extraFlags, "DOWNGRADED"],
      // The judge decides at run time; the rejected violation rule decided nothing.
      trialResult: { ...result.trialResult, status: "CANNOT_EVALUATE", failures: [], mutantDetected: null },
      enabled: true,
      attempts,
    });
  }
  const source = bestSource ?? (await fallbackElementSource(entry, session));
  return judgedFallback(entry, session, source, attempts, cleanCases, extraFlags);
}

/** JUDGED with the fallback question, validated (count + citations); FAILED without a usable source. */
async function judgedFallback(
  entry: CompileEntry,
  session: Session,
  source: ElementSource | null,
  attempts: CompileAttemptLog[],
  cleanCases: TestCase[],
  extraFlags: CompileFlag[]
): Promise<CompiledItemDraft> {
  if (source === null) return failedDraft(entry, attempts, cleanCases, [...extraFlags, "DOWNGRADED"]);
  const candidate: CompileCandidate = {
    checkKey: entry.checkKey,
    origin: entry.origin,
    class: "JUDGED",
    ruleYaml: null,
    question: entry.fallbackQuestion,
    elementSource: source,
    mutant: null,
    criterionKind: "criterion",
    citations: entry.sourceCitation ? [entry.sourceCitation] : [],
    allowedLiterals: entry.allowedLiterals,
    extraCleanCases: cleanCases,
  };
  const result = await validateCandidate(candidate, session.ctx);
  if (!result.ok) {
    const flags: CompileFlag[] = [...extraFlags, "DOWNGRADED"];
    if (result.rejectedBy === "NO_SOURCE") flags.push("NO_SOURCE");
    // Attempt 0: the fallback's own validation, not an LLM attempt.
    return failedDraft(entry, [...attempts, { attempt: 0, rejectedBy: result.rejectedBy, feedback: result.feedback }], cleanCases, flags);
  }
  return buildDraft(entry, {
    class: "JUDGED",
    ruleYaml: null,
    inventoryRuleId: null,
    violationRuleId: null,
    question: entry.fallbackQuestion,
    elementSource: source,
    testCases: result.testCases,
    compileOutcome: "DOWNGRADED",
    flags: [...result.flags, ...extraFlags, "DOWNGRADED"],
    trialResult: result.trialResult,
    enabled: true,
    attempts,
  });
}

function failedDraft(
  entry: CompileEntry,
  attempts: CompileAttemptLog[],
  cleanCases: TestCase[],
  flags: CompileFlag[]
): CompiledItemDraft {
  return buildDraft(entry, {
    class: "JUDGED",
    ruleYaml: null,
    inventoryRuleId: null,
    violationRuleId: null,
    question: entry.fallbackQuestion,
    elementSource: { kind: "none", countAtCompile: 0 },
    testCases: cleanCases,
    compileOutcome: "FAILED",
    flags,
    trialResult: null,
    // Out of the list, but kept on the version so the report can say why.
    enabled: false,
    attempts,
  });
}

async function toCandidate(
  entry: CompileEntry,
  answer: CompileAnswer,
  cleanCases: TestCase[],
  ctx: ValidationContext
): Promise<CompileCandidate> {
  const citations = entry.sourceCitation ? [entry.sourceCitation, ...answer.citations] : answer.citations;
  return {
    checkKey: entry.checkKey,
    origin: entry.origin,
    class: answer.class,
    ruleYaml: answer.ruleYaml,
    question: answer.question,
    elementSource: await withCount(answer.elementSource, ctx),
    mutant: answer.mutant,
    criterionKind: answer.criterionKind,
    citations: uniqueCitations(citations),
    allowedLiterals: entry.allowedLiterals,
    extraCleanCases: cleanCases,
  };
}

async function withCount(source: CompileAnswer["elementSource"], ctx: ValidationContext): Promise<ElementSource> {
  const draft: ElementSource =
    source.kind === "none"
      ? { kind: "none", countAtCompile: 0 }
      : source.kind === "glob"
        ? { kind: "glob", pattern: source.pattern, countAtCompile: 0 }
        : { kind: "graph", symbolKind: source.symbolKind, pathGlob: source.pathGlob, countAtCompile: 0 };
  if (draft.kind === "none") return draft;
  const count = await countElementSource(draft, ctx);
  return { ...draft, countAtCompile: count?.count ?? 0 };
}

/** The element source when the LLM gave none that counts: the catalog's own glob hints. */
async function fallbackElementSource(entry: CompileEntry, session: Session): Promise<ElementSource | null> {
  const globs = hintGlobs(entry.bindingSpec, session.profile.stack);
  if (globs.length > 0) {
    const pattern = globs.length === 1 ? globs[0] : `{${globs.join(",")}}`;
    const source = await withCount({ kind: "glob", pattern }, session.ctx);
    if (source.countAtCompile > 0) return source;
  }
  // Symbol hints: the files the profile bound to the entry.
  const files = (session.profile.hintFiles[entry.checkKey] ?? []).map((file) => file.path);
  if (files.length === 0) return entry.origin === "CATALOG" ? { kind: "none", countAtCompile: 0 } : null;
  const pattern = files.length === 1 ? files[0] : `{${files.join(",")}}`;
  return withCount({ kind: "glob", pattern }, session.ctx);
}

/** A PARTIAL keeps only its inventory rule: the rejected violation rule never runs. */
function inventoryOnly(ruleYaml: string, inventoryRuleId: string): string {
  const doc = parseYaml(ruleYaml) as { rules: Array<{ id?: unknown }> };
  return stringifyYaml({ rules: doc.rules.filter((rule) => rule.id === inventoryRuleId) });
}

type DraftFields = Pick<
  CompiledItemDraft,
  | "class"
  | "ruleYaml"
  | "inventoryRuleId"
  | "violationRuleId"
  | "question"
  | "elementSource"
  | "testCases"
  | "compileOutcome"
  | "trialResult"
  | "enabled"
  | "attempts"
> & { flags: CompileFlag[] };

/** Redacts every text that can hold client code, then hashes the result. */
function buildDraft(entry: CompileEntry, fields: DraftFields): CompiledItemDraft {
  const ruleYaml = redact(fields.ruleYaml);
  const question = redact(fields.question);
  const cls = fields.class;
  return {
    checkKey: entry.checkKey,
    origin: entry.origin,
    catalogId: entry.catalogId,
    catalogVersion: entry.catalogVersion,
    domain: entry.domain,
    intent: entry.intent,
    criterion: entry.criterion,
    severity: entry.severity,
    class: cls,
    standardRefs: entry.standardRefs,
    sourceCitation: entry.sourceCitation
      ? { ...entry.sourceCitation, quote: redact(entry.sourceCitation.quote) ?? "" }
      : null,
    ruleYaml,
    inventoryRuleId: fields.inventoryRuleId,
    violationRuleId: fields.violationRuleId,
    question,
    elementSource: fields.elementSource,
    testCases: fields.testCases.map(redactTestCase),
    compileOutcome: fields.compileOutcome,
    compileAttempts: fields.attempts.filter((a) => a.attempt > 0).length,
    compileFlags: [...new Set(fields.flags)].sort() as CompileFlag[],
    trialResult: fields.trialResult
      ? {
          ...fields.trialResult,
          failures: fields.trialResult.failures.map((f) => ({ ...f, snippet: redact(f.snippet) ?? "" })),
        }
      : null,
    enabled: fields.enabled,
    contentHash: computeItemContentHash({ ruleYaml, question, severity: entry.severity, class: cls }),
    position: 0,
    attempts: fields.attempts.map((a) => ({ ...a, feedback: (redact(a.feedback) ?? "").slice(0, FEEDBACK_LOG_MAX_CHARS) })),
    copiedFromItemId: null,
  };
}

function redactTestCase(testCase: TestCase): TestCase {
  return {
    ...testCase,
    patch: testCase.patch
      ? { find: redact(testCase.patch.find) ?? "", replace: redact(testCase.patch.replace) ?? "" }
      : null,
  };
}

function redact(text: string | null): string | null {
  return redactSecrets(text).value;
}

// ---------------------------------------------------------------------------
// LLM session: routing, budget, cost
// ---------------------------------------------------------------------------

export function createCompileLlm(input: Pick<CompileChecklistInput, "engine" | "model" | "keyConfig" | "repoPath">): CompileLlm {
  const budget = new ReviewerBudget(validateEnv().CHECKLIST_COMPILE_BUDGET_USD);
  // Like the reviewer and the judge: the budget caps PLATFORM spend. CLI engines
  // (the user's subscription) and BYOK (the user's key) cost the platform nothing.
  const managedSpend = !isCliEngine(input.engine) && input.keyConfig?.keySource !== "byok";
  let costUsd = new Prisma.Decimal(0);
  let budgetHit = false;

  return {
    async call(systemPrompt, userPrompt, label) {
      if (budgetHit) return { kind: "budget" };
      const qualityModel = getQualityModel();
      const estimated = managedSpend
        ? estimateCost(qualityModel, Math.ceil((systemPrompt.length + userPrompt.length) / 4), ESTIMATED_OUTPUT_TOKENS)
        : new Prisma.Decimal(0);
      if (!budget.claim(estimated)) {
        budgetHit = true;
        log.warn("[Checklist] compile budget exhausted; remaining entries become JUDGED", {
          label,
          spent: budget.total().toString(),
          limit: budget.limitUsd().toString(),
        });
        return { kind: "budget" };
      }
      try {
        const { response, viaCli } = await sendQualityPrompt(systemPrompt, userPrompt, {
          apiModel: qualityModel,
          model: input.model,
          repoPath: input.repoPath,
          engine: input.engine,
          apiTimeoutMs: COMPILE_API_TIMEOUT_MS,
          cliTimeoutMs: COMPILE_CLI_TIMEOUT_MS,
          cliMaxTurns: COMPILE_CLI_MAX_TURNS,
          // Read-only tools on the Claude CLI; the codex path ignores them.
          cliTools: COMPILE_CLI_TOOLS,
          keySource: input.keyConfig?.keySource,
          apiKey: input.keyConfig?.apiKey,
        });
        if (!viaCli && managedSpend) {
          costUsd = costUsd.plus(
            estimateCost(response.model || qualityModel, response.inputTokens ?? 0, response.outputTokens ?? 0)
          );
        }
        return { kind: "answer", content: response.content };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.warn("[Checklist] compile call failed", { label, engine: input.engine, error: message });
        return { kind: "error", message: `The LLM call failed: ${message.slice(0, 300)}` };
      }
    },
    costUsd: () => costUsd,
    budgetHit: () => budgetHit,
  };
}

// ---------------------------------------------------------------------------
// Plan helpers
// ---------------------------------------------------------------------------

async function latestCatalogVersion(domains: AuditDomain[]): Promise<number> {
  const latest = await prisma.checkCatalogEntry.aggregate({
    where: { domain: { in: domains }, active: true },
    _max: { catalogVersion: true },
  });
  const version = latest._max.catalogVersion;
  if (version === null) throw new Error(`compileChecklist: no active catalog entry for ${domains.join(", ")}; run npm run db:seed`);
  return version;
}

async function loadCatalogEntries(catalogVersion: number, domains: AuditDomain[]): Promise<CompileEntry[]> {
  const rows = await prisma.checkCatalogEntry.findMany({
    where: { catalogVersion, domain: { in: domains }, active: true },
    orderBy: { catalogId: "asc" },
    take: MAX_CATALOG_ENTRIES,
  });
  return rows.map((row) => ({
    checkKey: row.catalogId,
    origin: "CATALOG",
    catalogId: row.catalogId,
    catalogVersion: row.catalogVersion,
    domain: row.domain,
    intent: row.intent,
    criterion: row.criterion,
    severity: row.severity,
    standardRefs: row.standardRefs,
    allowedLiterals: row.allowedLiterals,
    bindingSpec: row.bindingSpec,
    fallbackQuestion: row.fallbackQuestion,
    sourceCitation: null,
  }));
}

/** Scoped recompile: the entry behind each base item in scope. */
async function scopedEntries(scope: string[], baseItems: ChecklistItem[]): Promise<CompileEntry[]> {
  const entries: CompileEntry[] = [];
  for (const checkKey of [...scope].sort(compare)) {
    const item = baseItems.find((candidate) => candidate.checkKey === checkKey);
    if (!item) throw new Error(`compileChecklist: scope key "${checkKey}" is not an item of the base version`);
    const catalog =
      item.catalogId && item.catalogVersion !== null
        ? await prisma.checkCatalogEntry.findUnique({
            where: { catalogId_catalogVersion: { catalogId: item.catalogId, catalogVersion: item.catalogVersion } },
          })
        : null;
    entries.push({
      checkKey: item.checkKey,
      origin: item.origin,
      catalogId: item.catalogId,
      catalogVersion: item.catalogVersion,
      domain: item.domain,
      intent: item.intent,
      criterion: item.criterion,
      severity: catalog?.severity ?? item.severity,
      standardRefs: item.standardRefs,
      allowedLiterals: catalog?.allowedLiterals ?? [],
      bindingSpec: catalog?.bindingSpec ?? null,
      fallbackQuestion: catalog?.fallbackQuestion ?? item.question ?? `Does this element satisfy: ${item.criterion}`,
      sourceCitation: readCitation(item.sourceCitation),
    });
  }
  return entries;
}

function positionsFor(plan: CompileEntry[], fullScope: boolean, baseItems: ChecklistItem[]): Map<string, number> {
  const positions = new Map<string, number>();
  plan.forEach((entry, index) => {
    const baseItem = fullScope ? undefined : baseItems.find((item) => item.checkKey === entry.checkKey);
    positions.set(entry.checkKey, baseItem?.position ?? index);
  });
  return positions;
}

/** The contested element becomes a clean test case: the recompiled rule must stay silent on it. */
function falsePositiveCase(fp: { checkKey: string; elementKey: string }, baseItems: ChecklistItem[]): TestCase {
  const item = baseItems.find((candidate) => candidate.checkKey === fp.checkKey);
  const trial = item?.trialResult as TrialResult | null | undefined;
  const cases = (item?.testCases as TestCase[] | null | undefined) ?? [];
  const file =
    trial?.failures?.find((failure) => failure.elementKey === fp.elementKey)?.filePath ??
    cases.find((testCase) => testCase.elementKey === fp.elementKey)?.file ??
    "";
  return { kind: "clean", file, patch: null, elementKey: fp.elementKey, expect: "silent", status: "missing" };
}

function readCitation(value: Prisma.JsonValue): CompileEntry["sourceCitation"] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { file, line, quote } = value as Record<string, unknown>;
  return typeof file === "string" && typeof line === "number" && typeof quote === "string" ? { file, line, quote } : null;
}

function rowToDraft(row: ChecklistItem, copied: boolean, baseItems: ChecklistItem[]): CompiledItemDraft {
  return {
    checkKey: row.checkKey,
    origin: row.origin,
    catalogId: row.catalogId,
    catalogVersion: row.catalogVersion,
    domain: row.domain,
    intent: row.intent,
    criterion: row.criterion,
    severity: row.severity,
    class: row.class,
    standardRefs: row.standardRefs,
    sourceCitation: readCitation(row.sourceCitation),
    ruleYaml: row.ruleYaml,
    inventoryRuleId: row.inventoryRuleId,
    violationRuleId: row.violationRuleId,
    question: row.question,
    elementSource: row.elementSource as unknown as ElementSource,
    testCases: (row.testCases as unknown as TestCase[] | null) ?? [],
    compileOutcome: row.compileOutcome,
    compileAttempts: row.compileAttempts,
    compileFlags: row.compileFlags as CompileFlag[],
    trialResult: (row.trialResult as unknown as TrialResult | null) ?? null,
    enabled: row.enabled,
    contentHash: row.contentHash,
    position: row.position,
    attempts: [],
    copiedFromItemId: copied ? (baseItems.find((item) => item.checkKey === row.checkKey)?.id ?? null) : null,
  };
}

export function buildSummary(
  items: CompiledItemDraft[],
  meta: { profile: ProjectProfile; budgetHit: boolean; costUsd: Prisma.Decimal }
): CompileSummary {
  const flagsByKind: CompileSummary["flagsByKind"] = {};
  for (const item of items) {
    for (const flag of item.compileFlags) flagsByKind[flag] = (flagsByKind[flag] ?? 0) + 1;
  }
  const live = items.filter((item) => item.compileOutcome !== "FAILED");
  return {
    items: items.length,
    compiled: live.filter((item) => item.class === "COMPILED").length,
    partial: live.filter((item) => item.class === "PARTIAL").length,
    judged: live.filter((item) => item.class === "JUDGED").length,
    failed: items.length - live.length,
    flagsByKind,
    attemptsTotal: items
      .filter((item) => item.copiedFromItemId === null)
      .reduce((sum, item) => sum + item.compileAttempts, 0),
    filesProfiled: meta.profile.files.length,
    budgetHit: meta.budgetHit,
    profileHash: meta.profile.hash,
    selectorVersion: meta.profile.selectorVersion,
    costUsd: Number(meta.costUsd.toFixed(6)),
  };
}

function uniqueCitations(citations: CompileCandidate["citations"]): CompileCandidate["citations"] {
  const seen = new Set<string>();
  return citations.filter((citation) => {
    const key = `${citation.file}\0${citation.line}\0${citation.quote}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
