import { createHash } from "node:crypto";
import type { FindingSeverity } from "@/generated/prisma";
import type { DomainMatchInputFinding } from "./types";

export { DOMAIN_MATCH_MAX_FINDINGS_PER_SIDE } from "./limits";
const DESCRIPTION_LIMIT = 500;

export function toDomainMatchInput(finding: {
  id: string;
  title: string;
  severity: FindingSeverity;
  reviewedSeverity: FindingSeverity | null;
  category: string | null;
  filePath: string | null;
  lineNumber: number | null;
  description: string;
}): DomainMatchInputFinding {
  const { id, title, severity, reviewedSeverity, category, filePath, lineNumber, description } = finding;
  return {
    id,
    title,
    severity: reviewedSeverity ?? severity,
    category,
    location: filePath === null || lineNumber === null ? filePath : `${filePath}:${lineNumber}`,
    description: description.slice(0, DESCRIPTION_LIMIT),
  };
}

function canonicalize(findings: DomainMatchInputFinding[]): DomainMatchInputFinding[] {
  const inputs = findings.map(({ id, title, severity, category, location, description }) => ({
    id, title, severity, category, location, description,
  }));
  return inputs.sort((a, b) => (a.id < b.id ? -1 : Number(a.id !== b.id)));
}

export function computeDomainMatchInputsHash(
  older: DomainMatchInputFinding[],
  newer: DomainMatchInputFinding[],
): string {
  const canonical = JSON.stringify({ older: canonicalize(older), newer: canonicalize(newer) });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * A stored match is stale when the visible findings of either side changed
 * after it ran: its pairs may then miss a finding.
 */
export function isDomainMatchStale(
  inputsHash: string,
  older: Parameters<typeof toDomainMatchInput>[0][],
  newer: Parameters<typeof toDomainMatchInput>[0][],
): boolean {
  return inputsHash !== computeDomainMatchInputsHash(
    older.map(toDomainMatchInput),
    newer.map(toDomainMatchInput),
  );
}
