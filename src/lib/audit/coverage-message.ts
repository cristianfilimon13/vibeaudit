import type { AuditDomain } from "@/generated/prisma";
import { DOMAIN_META } from "@/lib/domain-labels";

// Safe for client components: this module imports only types from Prisma. The
// coverage itself is computed on the server (`@/lib/audit/run-coverage`).

/**
 * The state of one domain of a run.
 * - EVALUATED: its audit finished, so it has a grade.
 * - FAILED: it has a result, but its audit did not finish.
 * - MISSING: the run expected it and it has no result.
 */
export type DomainOutcome = "EVALUATED" | "FAILED" | "MISSING";

export interface RunCoverage {
  /** "rows": the run has no valid plan, so its domains are those of its results. */
  basis: "plan" | "rows";
  /** The distinct domains of the run. */
  planned: number;
  evaluated: number;
  /** In plan order, then the domains outside the plan. */
  notEvaluated: { domain: AuditDomain; outcome: "FAILED" | "MISSING" }[];
  /** At least one domain, and every domain is EVALUATED. */
  complete: boolean;
}

const MAX_NAMED_DOMAINS = 3;

/** The coverage sentence of a partial run, or null when the coverage is complete. */
export function coverageMessage(coverage: RunCoverage): string | null {
  if (coverage.complete) return null;
  return [
    `Partial audit · ${coverage.evaluated} of ${coverage.planned} domains audited.`,
    ...notEvaluatedSentences(coverage.notEvaluated),
  ].join(" ");
}

/** Why a domain has no grade. `publicReason` is the stored public failure text. */
export function notAuditedReason(
  outcome: "FAILED" | "MISSING",
  publicReason: string | null,
): string {
  if (outcome === "MISSING") return "No result was recorded for this domain.";
  return publicReason || "The audit of this domain did not finish.";
}

function notEvaluatedSentences(notEvaluated: RunCoverage["notEvaluated"]): string[] {
  if (notEvaluated.length > MAX_NAMED_DOMAINS) {
    const named = notEvaluated.slice(0, MAX_NAMED_DOMAINS).map(({ domain }) => domainLabel(domain));
    const more = notEvaluated.length - MAX_NAMED_DOMAINS;
    return [`${named.join(", ")} and ${more} more were not audited.`];
  }

  const labels = (outcome: "FAILED" | "MISSING") =>
    notEvaluated.filter((entry) => entry.outcome === outcome).map(({ domain }) => domainLabel(domain));
  const failed = labels("FAILED");
  const missing = labels("MISSING");
  const sentences: string[] = [];
  if (failed.length > 0) sentences.push(`${joinLabels(failed)} failed.`);
  if (missing.length > 0) {
    sentences.push(`${joinLabels(missing)} ${missing.length === 1 ? "has" : "have"} no result.`);
  }
  return sentences;
}

function domainLabel(domain: AuditDomain): string {
  return DOMAIN_META[domain]?.label ?? domain;
}

function joinLabels(labels: string[]): string {
  if (labels.length <= 1) return labels.join("");
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}
