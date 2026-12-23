import type { ImportDiagnostic } from "./parser";

/**
 * The proofs a domain answer must give before the runner grades and certifies
 * it (ADR-47). The adapter says how the answer ended, the parser says what it
 * did with every finding title, and `runDomain` refuses the answer when the two
 * do not prove a complete report.
 */

/** How the engine ended its answer. The adapter reports it, the runner decides. */
export type AnswerCompletion =
  | { state: "complete" }
  | {
      state: "interrupted";
      reason:
        | "max_turns"
        | "token_limit"
        | "refusal"
        | "not_final"
        | "process_error"
        | "empty_answer";
    }
  /** The engine gives no signal that we can classify. */
  | { state: "unknown" };

/** Why an answer is rejected. */
export type IntegrityReason =
  | "answer_interrupted"
  | "answer_refused"
  | "no_report"
  | "end_not_proven"
  | "findings_lost";

// Stored on the failed domain and shown to the user: fixed text, with nothing
// from the answer in it (ADR-27).
const PUBLIC_MESSAGES: Record<IntegrityReason, string> = {
  answer_interrupted:
    "The engine stopped before it finished the report. Nothing from this answer was saved.",
  answer_refused:
    "The engine declined to write the report. Nothing from this answer was saved.",
  no_report: "The engine returned no audit report. Nothing from this answer was saved.",
  end_not_proven:
    "The answer does not show that the report is complete. Nothing from this answer was saved.",
  findings_lost:
    "The report holds findings that the import could not read. Nothing from this answer was saved.",
};

/** True for a text that a refused answer leaves on its domain. */
export function isIntegrityMessage(text: string): boolean {
  return Object.values(PUBLIC_MESSAGES).includes(text);
}

/** The answer failed a proof: the domain fails, and nothing starts a new call. */
export class AnswerIntegrityError extends Error {
  readonly publicMessage: string;

  constructor(
    readonly reason: IntegrityReason,
    readonly completion: AnswerCompletion,
    /** What the parser saw, or null when the answer was not parsed. */
    readonly diagnostic: ImportDiagnostic | null
  ) {
    super(PUBLIC_MESSAGES[reason]);
    this.name = "AnswerIntegrityError";
    this.publicMessage = PUBLIC_MESSAGES[reason];
  }
}

/**
 * Maps the Anthropic `stop_reason` to a completion state. It takes a string and
 * not the SDK type: the installed type does not list every value, and the CLI
 * envelope is not typed at all. A value nobody mapped is `unknown`, the safe side.
 */
export function classifyStopReason(stopReason: string | null | undefined): AnswerCompletion {
  switch (stopReason) {
    case "end_turn":
    case "stop_sequence":
      return { state: "complete" };
    case "max_tokens":
    case "model_context_window_exceeded":
      return { state: "interrupted", reason: "token_limit" };
    case "refusal":
      return { state: "interrupted", reason: "refusal" };
    case "tool_use":
    case "pause_turn":
      return { state: "interrupted", reason: "not_final" };
    default:
      return { state: "unknown" };
  }
}

/**
 * An answer with no text is a cut answer on every engine, whatever the signal
 * says. An interruption that the engine reports itself stays: a refusal with no
 * text is a refusal.
 */
export function endOfAnswer(content: string, completion: AnswerCompletion): AnswerCompletion {
  return completion.state !== "interrupted" && content.trim() === ""
    ? { state: "interrupted", reason: "empty_answer" }
    : completion;
}

/** The findings the import can account for. The declared total is compared with it. */
export function accountedFindings(diagnostic: ImportDiagnostic): number {
  return (
    diagnostic.imported +
    diagnostic.exactDuplicates +
    diagnostic.legacyCollapsed +
    diagnostic.skippedPositive
  );
}

/**
 * Step 1, before the parse: the engine did not cut the answer. An adapter that
 * sends no signal counts as `unknown`.
 */
export function checkAnswerEnd(
  content: string,
  completion: AnswerCompletion = { state: "unknown" }
): AnswerIntegrityError | null {
  const end = endOfAnswer(content, completion);
  if (end.state !== "interrupted") return null;
  return new AnswerIntegrityError(
    end.reason === "refusal" ? "answer_refused" : "answer_interrupted",
    end,
    null
  );
}

/** Steps 2 to 5, after the parse and before the grade. The first failed step wins. */
export function checkReportImport(
  diagnostic: ImportDiagnostic,
  completion: AnswerCompletion = { state: "unknown" }
): AnswerIntegrityError | null {
  const fail = (reason: IntegrityReason) =>
    new AnswerIntegrityError(reason, completion, diagnostic);
  const accounted = accountedFindings(diagnostic);
  const { declaredTotal } = diagnostic;
  const declaresMore = declaredTotal !== null && declaredTotal > accounted;

  // 2. Every recognized title is a row or is accounted for.
  if (diagnostic.openers > accounted) return fail("findings_lost");

  // 3. An ID that did not become a finding is an example in the text only when
  // the report itself declares no more findings than the import accounts for.
  if (diagnostic.unimportedRefs.length > 0 && (declaredTotal === null || declaresMore)) {
    return fail("findings_lost");
  }

  // 4. Zero findings gives grade A, so it needs positive evidence.
  if (diagnostic.imported === 0) {
    if (declaresMore) return fail("findings_lost");
    if (!diagnostic.zeroDeclared && !diagnostic.endsWithCoverage) return fail("no_report");
  }

  // 5. When the engine cannot prove the end, the last section must.
  if (completion.state === "unknown" && !diagnostic.endsWithCoverage) {
    return fail("end_not_proven");
  }

  return null;
}

/** The diagnostic for a log line: numbers and flags. The IDs come from the answer, so only their count. */
export function diagnosticNumbers(diagnostic: ImportDiagnostic) {
  const { unimportedRefs, ...numbers } = diagnostic;
  return { ...numbers, unimportedRefs: unimportedRefs.length };
}
