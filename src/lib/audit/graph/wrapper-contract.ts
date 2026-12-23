import { z } from "zod";

import { redactSecrets } from "@/lib/audit/secret-redaction";

export const CrgNodeKind = z.enum(["File", "Class", "Function", "Type", "Test", "Method"]);
export type CrgNodeKind = z.infer<typeof CrgNodeKind>;

export const CrgEdgeKind = z.enum([
  "CALLS",
  "IMPORTS_FROM",
  "INHERITS",
  "IMPLEMENTS",
  "CONTAINS",
  "TESTED_BY",
  "DEPENDS_ON",
  "REFERENCES",
]);
export type CrgEdgeKind = z.infer<typeof CrgEdgeKind>;

export const CrgNode = z.object({
  kind: z.string(),
  name: z.string(),
  qualified_name: z.string(),
  file_path: z.string(),
  line_start: z.number().int().nullable(),
  line_end: z.number().int().nullable(),
  language: z.string().nullable(),
  is_test: z.number().int(),
});
export type CrgNode = z.infer<typeof CrgNode>;

export const CrgEdge = z.object({
  kind: z.string(),
  source_qualified: z.string(),
  target_qualified: z.string(),
  file_path: z.string(),
  line: z.number().int().nullable(),
});
export type CrgEdge = z.infer<typeof CrgEdge>;

export interface CrgImportResult {
  filesIndexed: number;
  filesSkipped: number;
  symbolsInserted: number;
  edgesInserted: number;
  perLanguage: Record<string, { files: number; symbols: number }>;
}

export class CodeReviewGraphMissingError extends Error {
  constructor(message = "code-review-graph CLI not found on PATH") {
    super(message);
    this.name = "CodeReviewGraphMissingError";
  }
}

export class CodeReviewGraphRunError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;
  constructor(message: string, exitCode: number | null, stderr: string) {
    super(message);
    this.name = "CodeReviewGraphRunError";
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/**
 * Enough of `stderr` to identify the failure without turning a DB column into a
 * log file. Python traces are wide but the diagnosis is in the last few frames.
 */
const STDERR_TAIL_CHARS = 1_000;

/**
 * Operator-facing description of a graph-index failure.
 *
 * `CodeReviewGraphRunError` captures the subprocess's stderr, but callers used
 * to persist and log `err.message` alone — so a failure surfaced as
 * "code-review-graph exited with code 1" in the worker log, in
 * `Project.graphIndexError` and in `AuditRun.errorMessage`, none of which said
 * why. Diagnosing meant re-running the CLI by hand to read a traceback the
 * worker had already been handed.
 *
 * Takes the tail rather than the head: the exception line comes last.
 *
 * Redacted before returning. This string gets persisted, and a subprocess
 * traceback can echo an environment value — the same write-boundary rule that
 * governs findings governs it. The whole stderr is redacted before the tail is
 * cut: a cut first could split a secret and leave half of it unmatched.
 */
export function describeGraphError(err: unknown): string {
  const base = err instanceof Error ? err.message : String(err);
  if (!(err instanceof CodeReviewGraphRunError)) return base;

  const stderr = err.stderr.trim();
  if (!stderr) return base;

  const redacted = redactSecrets(stderr).value ?? stderr;
  const truncated = redacted.length > STDERR_TAIL_CHARS;
  const tail = truncated ? `…${redacted.slice(-STDERR_TAIL_CHARS)}` : redacted;

  return `${base}\n${tail}`;
}
