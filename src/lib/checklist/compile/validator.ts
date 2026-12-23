/**
 * The compile validator. Says whether one candidate check is good, without an LLM.
 *
 * Order (each failure returns `feedback` for the compiler's next attempt):
 *   1. schema (`parseRulePair`)                      → SCHEMA
 *   2. `opengrep --validate`                          → OPENGREP_VALIDATE
 *   3. trial run on the trial copy: ≥1 inventory element, else ZERO_ELEMENTS;
 *      every violation inside an inventory match      → RULE_PAIR_MISMATCH
 *   4. the mutant, applied to the trial copy, must add a NEW violation on the
 *      replaced lines, then is reverted               → MUTANT_NOT_DETECTED
 *   5. `extraCleanCases` must stay silent             → CLEAN_CASE_FIRED
 *   6. independent count: examined < 0.5 × count     → flag LOW_COVERAGE
 *   7. "value vs criterion": `criterionKind = value`  → VALUE_NOT_CRITERION;
 *      pattern literals outside `allowedLiterals`     → flag LITERAL_IN_PATTERN
 *   8. citations exist verbatim at file:line ± 3      → NO_SOURCE
 * A JUDGED candidate (`ruleYaml = null`) runs steps 6 and 8 only.
 *
 * Mutants touch only `ctx.trialDir` (never `ctx.repoPath`); the caller owns
 * the trial copy (`createTrialCopy`) and disposes it in `finally`.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CheckClass, ChecklistItemOrigin } from "@/generated/prisma";
import { normalizePath } from "@/lib/audit/lineage/key";
import { redactThenCap } from "@/lib/audit/secret-redaction";
import {
  OpengrepTimeoutError,
  runOpengrepScan,
  validateOpengrepRules,
  type OpengrepMatch,
} from "@/lib/checklist/opengrep/run";
import { log } from "@/lib/logger";

import { computeElementKey, symbolFromMetavars } from "../element-key";
import { countElementSource } from "../element-source";
import type { CompileFlag, ElementSource, TestCase, TrialFailure, TrialResult } from "../types";
import { extractPatternLiterals, parseRulePair } from "./rule-schema";
import { assertSafeRelativePath, resolveInsideReal, UnsafePathError } from "./trial-copy";

// ---------------------------------------------------------------------------
// Validator input and result
// ---------------------------------------------------------------------------

export type CompileCandidate = {
  checkKey: string;
  origin: ChecklistItemOrigin;
  class: CheckClass;
  ruleYaml: string | null;
  question: string | null;
  elementSource: ElementSource;
  mutant: { file: string; find: string; replace: string } | null;
  criterionKind: "criterion" | "value";
  citations: Array<{ file: string; line: number; quote: string }>;
  allowedLiterals: string[];
  extraCleanCases: TestCase[];
};

/** `graphDbPath`: the project's graph store, `null` without one (a dry run). */
export type ValidationContext = { repoPath: string; trialDir: string; files: string[]; graphDbPath: string | null };

export type ValidationResult = {
  ok: boolean;
  rejectedBy:
    | "SCHEMA"
    | "OPENGREP_VALIDATE"
    | "ZERO_ELEMENTS"
    | "RULE_PAIR_MISMATCH"
    | "MUTANT_NOT_DETECTED"
    | "CLEAN_CASE_FIRED"
    | "VALUE_NOT_CRITERION"
    | "NO_SOURCE"
    | null;
  feedback: string;
  flags: CompileFlag[];
  inventoryValid: boolean;
  inventoryRuleId: string | null;
  violationRuleId: string | null;
  trialResult: TrialResult;
  testCases: TestCase[];
};

export type ValidationRejection = NonNullable<ValidationResult["rejectedBy"]>;

/** 60 s per mutant. */
export const MUTANT_TIMEOUT_MS = 60_000;
/** Citations must sit at `file:line` within this many lines. */
export const CITATION_LINE_TOLERANCE = 3;
/** `examined < LOW_COVERAGE_RATIO × count` → LOW_COVERAGE. */
export const LOW_COVERAGE_RATIO = 0.5;
const SNIPPET_MAX_CHARS = 8_000;
const FEEDBACK_MAX_ITEMS = 5;

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

type Draft = {
  flags: Set<CompileFlag>;
  notes: string[];
  inventoryValid: boolean;
  inventoryRuleId: string | null;
  violationRuleId: string | null;
  trialResult: TrialResult;
  testCases: TestCase[];
};

export async function validateCandidate(
  candidate: CompileCandidate,
  ctx: ValidationContext
): Promise<ValidationResult> {
  const draft: Draft = {
    flags: new Set(),
    notes: [],
    inventoryValid: false,
    inventoryRuleId: null,
    violationRuleId: null,
    trialResult: {
      status: "CANNOT_EVALUATE",
      elementsExamined: 0,
      elementsExpected: null,
      failures: [],
      mutantDetected: null,
    },
    testCases: [],
  };
  const result =
    candidate.ruleYaml === null
      ? await validateJudged(candidate, ctx, draft)
      : await validateRulePair(candidate, candidate.ruleYaml, ctx, draft);
  log.info("[Checklist] candidate validated", {
    checkKey: candidate.checkKey,
    class: candidate.class,
    ok: result.ok,
    rejectedBy: result.rejectedBy,
    flags: result.flags,
    elementsExamined: result.trialResult.elementsExamined,
  });
  return result;
}

// ---------------------------------------------------------------------------
// JUDGED: steps 6 and 8
// ---------------------------------------------------------------------------

async function validateJudged(
  candidate: CompileCandidate,
  ctx: ValidationContext,
  draft: Draft
): Promise<ValidationResult> {
  if (candidate.class !== "JUDGED") {
    return reject(draft, "SCHEMA", `A ${candidate.class} check needs a \`ruleYaml\` rule pair; only a JUDGED check may omit it.`);
  }
  if (!candidate.question?.trim()) {
    return reject(draft, "SCHEMA", "A JUDGED check needs a narrow `question` for the judge.");
  }
  draft.testCases = [...candidate.extraCleanCases];

  // 6. The judged elements ARE the independent source: nothing to under-cover.
  const expected = await countElementSource(candidate.elementSource, ctx);
  draft.trialResult = {
    status: "CANNOT_EVALUATE",
    elementsExamined: expected?.count ?? 0,
    elementsExpected: expected?.count ?? null,
    failures: [],
    mutantDetected: null,
  };
  if (expected?.count === 0) {
    draft.flags.add("ZERO_ELEMENTS");
    draft.notes.push("The element source matches no element: this check will be CANNOT_EVALUATE until it does.");
  }

  // 8.
  const citationProblem = await checkCitations(candidate, ctx);
  if (citationProblem) return reject(draft, "NO_SOURCE", citationProblem);
  return accept(draft);
}

// ---------------------------------------------------------------------------
// COMPILED / PARTIAL: steps 1-8
// ---------------------------------------------------------------------------

async function validateRulePair(
  candidate: CompileCandidate,
  ruleYaml: string,
  ctx: ValidationContext,
  draft: Draft
): Promise<ValidationResult> {
  if (candidate.class === "JUDGED") {
    return reject(draft, "SCHEMA", "A JUDGED check has no rule: send `ruleYaml: null` and a `question`.");
  }

  // 1. Schema.
  const parsed = parseRulePair(ruleYaml);
  if (!parsed.ok) return reject(draft, "SCHEMA", `Rule YAML rejected: ${parsed.reason}`);
  const expectedInventoryId = `${candidate.checkKey}.inventory`;
  const expectedViolationId = `${candidate.checkKey}.violation`;
  if (parsed.inventoryRuleId !== expectedInventoryId || parsed.violationRuleId !== expectedViolationId) {
    return reject(
      draft,
      "SCHEMA",
      `Rule ids must be "${expectedInventoryId}" and "${expectedViolationId}", found "${parsed.inventoryRuleId}" and "${parsed.violationRuleId}".`
    );
  }
  draft.inventoryRuleId = parsed.inventoryRuleId;
  draft.violationRuleId = parsed.violationRuleId;

  const rulesDir = await fs.mkdtemp(path.join(os.tmpdir(), "vibeaudit-checklist-rule-"));
  try {
    const rulesPath = path.join(rulesDir, "rules.yaml");
    await fs.writeFile(rulesPath, ruleYaml, "utf8");

    // 2. Opengrep's own validation.
    const validation = await validateOpengrepRules(rulesPath);
    if (!validation.ok) {
      return reject(draft, "OPENGREP_VALIDATE", `opengrep --validate rejected the rules: ${validation.message}`);
    }

    // 3. Trial run on the current code.
    const trial = await runOpengrepScan({ cwd: ctx.trialDir, rulesPath });
    const files = new FileLines(ctx.trialDir);
    const { elements: inventory, refused } = await toElements(
      trial.matches.filter((match) => match.ruleId === parsed.inventoryRuleId),
      files
    );
    // A file that resolves outside the trial copy is skipped, its violations
    // with it: never read, never a compile failure.
    for (const file of refused) {
      log.warn("[Checklist] trial match outside the project skipped", { checkKey: candidate.checkKey, file });
      draft.notes.push(`Skipped "${file}": it resolves outside the project.`);
    }
    const violations = trial.matches.filter(
      (match) => match.ruleId === parsed.violationRuleId && !refused.has(normalizePath(match.path))
    );
    if (inventory.length === 0) {
      return reject(
        draft,
        "ZERO_ELEMENTS",
        `The inventory rule "${parsed.inventoryRuleId}" matched no element in the project; bind it to the project's real files and symbols.`
      );
    }
    draft.inventoryValid = true;

    const failures: TrialFailure[] = [];
    const orphans: OpengrepMatch[] = [];
    for (const violation of violations) {
      const element = containingElement(inventory, violation);
      if (!element) {
        orphans.push(violation);
        continue;
      }
      failures.push({
        elementKey: element.key,
        filePath: element.path,
        lineNumber: violation.startLine,
        snippet: await files.snippet(element.path, violation.startLine, violation.endLine),
      });
    }
    draft.trialResult = {
      status: failures.length > 0 ? "FAIL" : "PASS",
      elementsExamined: inventory.length,
      elementsExpected: null,
      failures,
      mutantDetected: null,
    };
    if (orphans.length > 0) {
      return reject(
        draft,
        "RULE_PAIR_MISMATCH",
        `Every violation must sit inside an inventory match (same file, within its lines). Outside the inventory: ${formatLocations(orphans)}. Make the violation rule the inventory pattern plus the negative condition.`
      );
    }

    // 4. The mutant.
    const mutant = await checkMutant(candidate, ctx, rulesPath, parsed, inventory, violations);
    draft.testCases.push(...mutant.testCases);
    draft.trialResult.mutantDetected = mutant.detected;
    if (!mutant.detected) return reject(draft, "MUTANT_NOT_DETECTED", mutant.feedback);

    // 5. Clean cases from a contested false positive.
    for (const cleanCase of candidate.extraCleanCases) {
      const fired = failures.filter((failure) =>
        cleanCase.elementKey
          ? failure.elementKey === cleanCase.elementKey
          : failure.filePath === normalizePath(cleanCase.file)
      );
      if (fired.length > 0) {
        return reject(
          draft,
          "CLEAN_CASE_FIRED",
          `The violation rule still fires on the element contested as a false positive (${normalizePath(cleanCase.file)}, line ${fired[0].lineNumber}); narrow it so that element stays silent.`
        );
      }
      draft.testCases.push({ ...cleanCase, status: "validated" });
    }
  } finally {
    await fs.rm(rulesDir, { recursive: true, force: true });
  }

  // 6. Independent count.
  const expected = await countElementSource(candidate.elementSource, ctx);
  draft.trialResult.elementsExpected = expected?.count ?? null;
  if (expected && draft.trialResult.elementsExamined < LOW_COVERAGE_RATIO * expected.count) {
    draft.flags.add("LOW_COVERAGE");
    draft.notes.push(
      `LOW_COVERAGE: the inventory examined ${draft.trialResult.elementsExamined} elements, the element source counts ${expected.count}.`
    );
  }

  // 7. Value vs criterion.
  if (candidate.criterionKind === "value") {
    return reject(
      draft,
      "VALUE_NOT_CRITERION",
      "The check encodes today's value, not the criterion. Compile the general requirement applied to the project's elements."
    );
  }
  const allowed = new Set(candidate.allowedLiterals);
  const literals = extractPatternLiterals(ruleYaml).filter((literal) => !allowed.has(literal));
  if (literals.length > 0) {
    draft.flags.add("LITERAL_IN_PATTERN");
    draft.notes.push(
      `LITERAL_IN_PATTERN: literals outside allowedLiterals: ${literals.slice(0, FEEDBACK_MAX_ITEMS).map((l) => JSON.stringify(l)).join(", ")}.`
    );
  }

  // 8. Citations.
  const citationProblem = await checkCitations(candidate, ctx);
  if (citationProblem) return reject(draft, "NO_SOURCE", citationProblem);
  return accept(draft);
}

// ---------------------------------------------------------------------------
// Step 4 — the mutant
// ---------------------------------------------------------------------------

type Element = {
  path: string;
  startLine: number;
  endLine: number;
  key: string;
};

type MutantOutcome = { detected: boolean; feedback: string; testCases: TestCase[] };

async function checkMutant(
  candidate: CompileCandidate,
  ctx: ValidationContext,
  rulesPath: string,
  parsed: { violationRuleId: string; interfile: boolean },
  inventory: Element[],
  violations: OpengrepMatch[]
): Promise<MutantOutcome> {
  const missing = (feedback: string): MutantOutcome => ({ detected: false, feedback, testCases: [] });
  const mutant = candidate.mutant;
  if (!mutant) {
    return missing("A compiled check needs a mutant `{file, find, replace}`: a minimal patch on a real inventory element that makes the violation rule fire.");
  }

  let file: string;
  try {
    file = assertSafeRelativePath(mutant.file);
  } catch (error) {
    if (error instanceof UnsafePathError) return missing(`Mutant file "${mutant.file}" must be a repo-relative path without "..".`);
    throw error;
  }
  if (!new Set(ctx.files.map(normalizePath)).has(file)) {
    return missing(`Mutant file "${file}" is not in the project's file list.`);
  }
  if (mutant.find === "" || mutant.find === mutant.replace) {
    return missing("Mutant `find` must be non-empty and differ from `replace`.");
  }

  let target: string;
  try {
    target = await resolveInsideReal(ctx.trialDir, file);
  } catch (error) {
    if (error instanceof UnsafePathError) return missing(`Mutant file "${file}" resolves outside the project.`);
    throw error;
  }
  const original = await fs.readFile(target, "utf8");
  const index = original.indexOf(mutant.find);
  if (index === -1) return missing(`Mutant \`find\` text does not occur in ${file}; copy it verbatim from the file.`);
  if (original.indexOf(mutant.find, index + 1) !== -1) {
    return missing(`Mutant \`find\` text occurs more than once in ${file}; widen it so it is unique.`);
  }

  const startLine = lineAt(original, index);
  // A trailing newline ends the last patched line; it does not touch the next one.
  const oldEndLine = startLine + countNewlines(mutant.find.replace(/\r?\n$/, ""));
  const newEndLine = startLine + countNewlines(mutant.replace.replace(/\r?\n$/, ""));
  const fileElements = inventory.filter((element) => element.path === file);
  const element = fileElements.find((el) => el.startLine <= startLine && startLine <= el.endLine);
  if (!element) {
    return missing(
      `The mutant must patch a real inventory element; line ${startLine} of ${file} is in none (inventory in this file: ${fileElements.map((el) => `lines ${el.startLine}-${el.endLine}`).join(", ") || "none"}).`
    );
  }

  const fileViolations = violations.filter((v) => normalizePath(v.path) === file);
  const preTouching = fileViolations.filter((v) => overlaps(v, startLine, oldEndLine));
  const failingKeys = new Set(
    violations
      .map((v) => containingElement(inventory, v)?.key)
      .filter((key): key is string => key !== undefined)
  );
  const passingExists = inventory.some((el) => !failingKeys.has(el.key));
  if (preTouching.length > 0 && passingExists) {
    return missing(
      `The mutant patches an element that already fails (${file}:${startLine}); patch an element that passes today so the new violation is visible.`
    );
  }

  const mutated = original.slice(0, index) + mutant.replace + original.slice(index + mutant.find.length);
  let post: OpengrepMatch[];
  await fs.writeFile(target, mutated, "utf8");
  try {
    const scan = await runOpengrepScan({
      cwd: ctx.trialDir,
      rulesPath,
      // Interfile taint needs the sources' files too.
      targets: parsed.interfile ? undefined : [file],
      timeoutMs: MUTANT_TIMEOUT_MS,
    });
    post = scan.matches;
  } catch (error) {
    if (error instanceof OpengrepTimeoutError) {
      return missing(`The rule did not finish on the mutant within ${MUTANT_TIMEOUT_MS / 1000}s; simplify the pattern.`);
    }
    throw error;
  } finally {
    await fs.writeFile(target, original, "utf8");
  }

  const postTouching = post.filter(
    (m) => m.ruleId === parsed.violationRuleId && normalizePath(m.path) === file && overlaps(m, startLine, newEndLine)
  );
  const detected = postTouching.length > preTouching.length;
  const testCases: TestCase[] = [
    {
      kind: "mutant",
      file,
      patch: { find: mutant.find, replace: mutant.replace },
      elementKey: element.key,
      expect: "fire",
      status: detected ? "validated" : "missing",
    },
    {
      kind: "clean",
      file,
      patch: null,
      elementKey: element.key,
      expect: "silent",
      status: preTouching.length === 0 ? "validated" : "noisy",
    },
  ];
  return {
    detected,
    testCases,
    feedback: detected
      ? ""
      : `The violation rule did not report a new violation on the mutated lines (${file}:${startLine}-${newEndLine}). The rule cannot fail on this broken code: fix the violation pattern or choose a mutant that breaks the criterion.`,
  };
}

// ---------------------------------------------------------------------------
// Step 8 — citations
// ---------------------------------------------------------------------------

async function checkCitations(candidate: CompileCandidate, ctx: ValidationContext): Promise<string | null> {
  if (candidate.origin === "INVARIANT" && candidate.citations.length === 0) {
    return "A project invariant needs at least one citation `{file, line, quote}` from the project's docs or code.";
  }
  const known = new Set(ctx.files.map(normalizePath));
  for (const citation of candidate.citations) {
    const label = `${citation.file}:${citation.line}`;
    let file: string;
    try {
      file = assertSafeRelativePath(citation.file);
    } catch (error) {
      if (error instanceof UnsafePathError) return `Citation ${label}: the file must be a repo-relative path without "..".`;
      throw error;
    }
    // Only the walker's files: a citation can never make us read `.env`.
    if (!known.has(file)) return `Citation ${label}: the file is not in the project's file list.`;
    const quote = citation.quote.trim();
    if (quote === "" || !Number.isInteger(citation.line) || citation.line < 1) {
      return `Citation ${label}: needs a positive line and a non-empty quote.`;
    }
    let source: string;
    try {
      source = await resolveInsideReal(ctx.repoPath, file);
    } catch (error) {
      // A symlink out of the repo is never read: the citation has no source.
      if (error instanceof UnsafePathError) return `Citation ${label}: the file resolves outside the project.`;
      throw error;
    }
    const lines = (await fs.readFile(source, "utf8")).split(/\r?\n/);
    const from = Math.max(0, citation.line - 1 - CITATION_LINE_TOLERANCE);
    const to = Math.min(lines.length, citation.line + CITATION_LINE_TOLERANCE);
    if (!lines.slice(from, to).join("\n").includes(quote)) {
      return `Citation ${label}: the quote does not appear verbatim within ±${CITATION_LINE_TOLERANCE} lines; quote the source exactly.`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Reads trial-copy files once each, boundary-checked. */
class FileLines {
  private readonly cache = new Map<string, Promise<string[]>>();

  constructor(private readonly root: string) {}

  lines(file: string): Promise<string[]> {
    let cached = this.cache.get(file);
    if (!cached) {
      cached = resolveInsideReal(this.root, file)
        .then((target) => fs.readFile(target, "utf8"))
        .then((text) => text.split(/\r?\n/));
      this.cache.set(file, cached);
    }
    return cached;
  }

  async snippet(file: string, startLine: number, endLine: number): Promise<string> {
    return redactThenCap((await this.lines(file)).slice(startLine - 1, endLine).join("\n"), SNIPPET_MAX_CHARS);
  }
}

/**
 * Inventory matches → elements. A match in a file that resolves outside the
 * trial copy is not read: it gives no element, and its file is in `refused`.
 */
async function toElements(
  matches: OpengrepMatch[],
  files: FileLines
): Promise<{ elements: Element[]; refused: Set<string> }> {
  const refused = new Set<string>();
  const elements = await Promise.all(
    matches.map(async (match): Promise<Element | null> => {
      const file = normalizePath(match.path);
      let lines: string[];
      try {
        lines = await files.lines(file);
      } catch (error) {
        if (!(error instanceof UnsafePathError)) throw error;
        refused.add(file);
        return null;
      }
      const firstLine = lines[match.startLine - 1] ?? "";
      return {
        path: file,
        startLine: match.startLine,
        endLine: match.endLine,
        key: computeElementKey({ filePath: file, symbol: symbolFromMetavars(match.metavars), firstLine }),
      };
    })
  );
  return { elements: elements.filter((element): element is Element => element !== null), refused };
}

/** The smallest inventory element that holds the whole match. */
function containingElement(inventory: Element[], match: OpengrepMatch): Element | undefined {
  const file = normalizePath(match.path);
  return inventory
    .filter((el) => el.path === file && el.startLine <= match.startLine && match.endLine <= el.endLine)
    .sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
}

function overlaps(match: { startLine: number; endLine: number }, from: number, to: number): boolean {
  return match.startLine <= to && from <= match.endLine;
}

function lineAt(text: string, index: number): number {
  return countNewlines(text.slice(0, index)) + 1;
}

function countNewlines(text: string): number {
  return text.split("\n").length - 1;
}

function formatLocations(matches: OpengrepMatch[]): string {
  const shown = matches.slice(0, FEEDBACK_MAX_ITEMS).map((m) => `${normalizePath(m.path)}:${m.startLine}-${m.endLine}`);
  const more = matches.length - shown.length;
  return shown.join(", ") + (more > 0 ? ` (+${more} more)` : "");
}

function reject(draft: Draft, rejectedBy: ValidationRejection, feedback: string): ValidationResult {
  return build(draft, false, rejectedBy, [feedback, ...draft.notes].join("\n"));
}

function accept(draft: Draft): ValidationResult {
  return build(draft, true, null, draft.notes.join("\n"));
}

function build(
  draft: Draft,
  ok: boolean,
  rejectedBy: ValidationRejection | null,
  feedback: string
): ValidationResult {
  return {
    ok,
    rejectedBy,
    feedback,
    flags: [...draft.flags],
    inventoryValid: draft.inventoryValid,
    inventoryRuleId: draft.inventoryRuleId,
    violationRuleId: draft.violationRuleId,
    trialResult: draft.trialResult,
    testCases: draft.testCases,
  };
}
