import type { FindingSeverity } from "@/generated/prisma";
import { redactedPathMetadata, type RedactedPathMetadata } from "./fingerprint";
import type { ParsedFinding } from "./parser";
import { redactAndCapFindingBody, redactSecrets } from "./secret-redaction";

/** The columns of one LLM finding, without its result id and its fingerprint. */
export interface PreparedLlmFinding {
  severity: FindingSeverity;
  category: string;
  title: string;
  description: string;
  filePath: string | null;
  /** Present only when the path held a secret and was left out. */
  sourceMetadata?: RedactedPathMetadata;
  lineNumber: number | null;
  codeSnippet: string | null;
  suggestion: string | null;
  findingRef: string | null;
  redactionApplied: boolean;
}

export function prepareLlmFindingRow(finding: ParsedFinding): PreparedLlmFinding {
  const category = redactSecrets(finding.category);
  const title = redactSecrets(finding.title);
  const pathMetadata = redactedPathMetadata(finding.filePath);
  // The parser checks oversized bodies before capping them. A second pass
  // would apply the detection limits to masked text instead of the original.
  const body = finding.redactionApplied === undefined ? redactAndCapFindingBody(finding) : finding;
  return {
    severity: finding.severity,
    category: category.value ?? finding.category,
    title: title.value ?? finding.title,
    description: body.description,
    filePath: pathMetadata ? null : finding.filePath,
    ...(pathMetadata && { sourceMetadata: pathMetadata }),
    lineNumber: finding.lineNumber,
    codeSnippet: body.codeSnippet,
    suggestion: body.suggestion,
    findingRef: finding.findingRef,
    redactionApplied: !!pathMetadata || category.changed || title.changed || body.redactionApplied === true,
  };
}
