// @vitest-environment node

import { describe, expect, it } from "vitest";

import {
  accountedFindings,
  AnswerIntegrityError,
  checkAnswerEnd,
  checkReportImport,
  classifyStopReason,
  diagnosticNumbers,
  type AnswerCompletion,
  type IntegrityReason,
} from "@/lib/audit/answer-integrity";
import type { ImportDiagnostic } from "@/lib/audit/parser";

const COMPLETE: AnswerCompletion = { state: "complete" };
const UNKNOWN: AnswerCompletion = { state: "unknown" };

/** A report with two findings that proves everything. */
function diagnostic(overrides: Partial<ImportDiagnostic> = {}): ImportDiagnostic {
  return {
    openers: 2,
    imported: 2,
    exactDuplicates: 0,
    legacyCollapsed: 0,
    skippedPositive: 0,
    unimportedRefs: [],
    declaredTotal: 2,
    zeroDeclared: false,
    endsWithCoverage: true,
    ...overrides,
  };
}

const NO_FINDINGS = { openers: 0, imported: 0, declaredTotal: null } as const;

describe("classifyStopReason", () => {
  it.each<[string | null | undefined, AnswerCompletion]>([
    ["end_turn", { state: "complete" }],
    ["stop_sequence", { state: "complete" }],
    ["max_tokens", { state: "interrupted", reason: "token_limit" }],
    ["model_context_window_exceeded", { state: "interrupted", reason: "token_limit" }],
    ["refusal", { state: "interrupted", reason: "refusal" }],
    ["tool_use", { state: "interrupted", reason: "not_final" }],
    ["pause_turn", { state: "interrupted", reason: "not_final" }],
    ["a_reason_from_next_year", { state: "unknown" }],
    ["END_TURN", { state: "unknown" }],
    ["", { state: "unknown" }],
    [null, { state: "unknown" }],
    [undefined, { state: "unknown" }],
  ])("maps %j", (stopReason, completion) => {
    expect(classifyStopReason(stopReason)).toEqual(completion);
  });
});

describe("AnswerIntegrityError", () => {
  it.each<[IntegrityReason, string]>([
    [
      "answer_interrupted",
      "The engine stopped before it finished the report. Nothing from this answer was saved.",
    ],
    ["answer_refused", "The engine declined to write the report. Nothing from this answer was saved."],
    ["no_report", "The engine returned no audit report. Nothing from this answer was saved."],
    [
      "end_not_proven",
      "The answer does not show that the report is complete. Nothing from this answer was saved.",
    ],
    [
      "findings_lost",
      "The report holds findings that the import could not read. Nothing from this answer was saved.",
    ],
  ])("gives the fixed text of %s as both messages", (reason, text) => {
    const error = new AnswerIntegrityError(reason, UNKNOWN, null);

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: "AnswerIntegrityError",
      reason,
      message: text,
      publicMessage: text,
      completion: UNKNOWN,
      diagnostic: null,
    });
  });
});

describe("checkAnswerEnd — step 1", () => {
  it.each<[AnswerCompletion, IntegrityReason]>([
    [{ state: "interrupted", reason: "max_turns" }, "answer_interrupted"],
    [{ state: "interrupted", reason: "token_limit" }, "answer_interrupted"],
    [{ state: "interrupted", reason: "not_final" }, "answer_interrupted"],
    [{ state: "interrupted", reason: "process_error" }, "answer_interrupted"],
    [{ state: "interrupted", reason: "empty_answer" }, "answer_interrupted"],
    [{ state: "interrupted", reason: "refusal" }, "answer_refused"],
  ])("rejects %j", (completion, reason) => {
    expect(checkAnswerEnd("## Summary\n\n## Coverage", completion)).toMatchObject({
      reason,
      completion,
      diagnostic: null,
    });
  });

  it.each<[string, AnswerCompletion | undefined]>([
    ["complete", COMPLETE],
    ["unknown", UNKNOWN],
    ["absent", undefined],
  ])("lets an answer with text through when the signal is %s", (_label, completion) => {
    expect(checkAnswerEnd("## Coverage", completion)).toBeNull();
  });

  it.each<[string, string, AnswerCompletion | undefined]>([
    ["no text and a complete signal", "", COMPLETE],
    ["no text and an unknown signal", "", UNKNOWN],
    ["no text and no signal", "", undefined],
    ["only white space and no signal", " \n\t\n", undefined],
  ])("rejects an answer with %s as empty", (_label, content, completion) => {
    expect(checkAnswerEnd(content, completion)).toMatchObject({
      reason: "answer_interrupted",
      completion: { state: "interrupted", reason: "empty_answer" },
    });
  });

  it("keeps the engine's own reason on an empty answer", () => {
    expect(checkAnswerEnd("", { state: "interrupted", reason: "refusal" })).toMatchObject({
      reason: "answer_refused",
      completion: { state: "interrupted", reason: "refusal" },
    });
  });
});

describe("checkReportImport — steps 2 to 5", () => {
  it.each<[string, Partial<ImportDiagnostic>, AnswerCompletion | undefined]>([
    ["a report that proves everything", {}, COMPLETE],
    ["a complete signal and no final Coverage", { endsWithCoverage: false }, COMPLETE],
    ["no signal and the final Coverage", {}, undefined],
    [
      "titles accounted for in every other way",
      { openers: 5, exactDuplicates: 1, legacyCollapsed: 1, skippedPositive: 1 },
      COMPLETE,
    ],
    ["an unknown ID and a total that is accounted for", { unimportedRefs: ["H-09"] }, COMPLETE],
    [
      "an unknown ID and a total that needs the skipped titles",
      { openers: 3, skippedPositive: 1, declaredTotal: 3, unimportedRefs: ["H-09"] },
      COMPLETE,
    ],
    ["a total above the import and no unknown ID", { declaredTotal: 9 }, COMPLETE],
    ["a total below the import", { declaredTotal: 1 }, COMPLETE],
    ["no severity table", { declaredTotal: null }, COMPLETE],
    [
      "zero findings and a table of zeros",
      { ...NO_FINDINGS, declaredTotal: 0, zeroDeclared: true, endsWithCoverage: false },
      COMPLETE,
    ],
    ["zero findings and the final Coverage", NO_FINDINGS, COMPLETE],
    ["zero findings, no signal and the final Coverage", NO_FINDINGS, UNKNOWN],
  ])("accepts %s", (_label, overrides, completion) => {
    expect(checkReportImport(diagnostic(overrides), completion)).toBeNull();
  });

  it.each<[string, Partial<ImportDiagnostic>, AnswerCompletion | undefined, IntegrityReason]>([
    ["step 2: a title with no row", { openers: 3 }, COMPLETE, "findings_lost"],
    [
      "step 3: an unknown ID and a higher total",
      { unimportedRefs: ["H-09"], declaredTotal: 3 },
      COMPLETE,
      "findings_lost",
    ],
    [
      "step 3: an unknown ID and no table",
      { unimportedRefs: ["H-09"], declaredTotal: null },
      COMPLETE,
      "findings_lost",
    ],
    [
      "step 4: zero findings and a total above zero",
      { ...NO_FINDINGS, declaredTotal: 4 },
      COMPLETE,
      "findings_lost",
    ],
    [
      "step 4: zero findings and no evidence",
      { ...NO_FINDINGS, endsWithCoverage: false },
      COMPLETE,
      "no_report",
    ],
    ["step 5: an unknown signal and no final Coverage", { endsWithCoverage: false }, UNKNOWN, "end_not_proven"],
    ["step 5: no signal and no final Coverage", { endsWithCoverage: false }, undefined, "end_not_proven"],
    [
      "step 5: zero findings, a table of zeros and no signal",
      { ...NO_FINDINGS, declaredTotal: 0, zeroDeclared: true, endsWithCoverage: false },
      undefined,
      "end_not_proven",
    ],
  ])("rejects at %s", (_label, overrides, completion, reason) => {
    const seen = diagnostic(overrides);

    expect(checkReportImport(seen, completion)).toMatchObject({
      reason,
      completion: completion ?? UNKNOWN,
      diagnostic: seen,
    });
  });

  // Each report fails its own step and every later one.
  it.each<[string, Partial<ImportDiagnostic>, IntegrityReason]>([
    ["2 before 4 and 5", { ...NO_FINDINGS, openers: 1, endsWithCoverage: false }, "findings_lost"],
    ["3 before 4 and 5", { ...NO_FINDINGS, unimportedRefs: ["H-09"], endsWithCoverage: false }, "findings_lost"],
    [
      "the total of step 4 before its evidence and 5",
      { ...NO_FINDINGS, declaredTotal: 4, endsWithCoverage: false },
      "findings_lost",
    ],
    ["the evidence of step 4 before 5", { ...NO_FINDINGS, endsWithCoverage: false }, "no_report"],
  ])("checks %s", (_label, overrides, reason) => {
    expect(checkReportImport(diagnostic(overrides), UNKNOWN)).toMatchObject({ reason });
  });
});

describe("diagnostic numbers", () => {
  const seen = diagnostic({
    openers: 9,
    exactDuplicates: 3,
    legacyCollapsed: 4,
    skippedPositive: 5,
    unimportedRefs: ["H-09", "M-07"],
  });

  it("counts rows, duplicates, merges and skipped titles as accounted for", () => {
    expect(accountedFindings(seen)).toBe(14);
  });

  it("gives the count of the unknown IDs, not the IDs", () => {
    expect(diagnosticNumbers(seen)).toEqual({ ...seen, unimportedRefs: 2 });
  });
});
