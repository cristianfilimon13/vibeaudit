/**
 * The project's own invariants.
 *
 * One LLM call reads the doc excerpts of the profile and returns at most 15
 * invariants `{ title, criterion, severity, domain, citation: { file, line,
 * quote } }`. Each one is checked here before it is compiled: its citation
 * must exist verbatim at `file:line` (±3 lines) in the profile's docs, and its
 * domain must be one of the compile's domains (the LLM picks it from
 * `input.domains`). An accepted invariant compiles like a catalog entry, with
 * `origin = INVARIANT` and `checkKey = "INV-" + sha8(file + ":" + quote)`.
 */
import { createHash } from "node:crypto";

import type { AuditDomain } from "@/generated/prisma";
import { normalizePath } from "@/lib/audit/lineage/key";
import { log } from "@/lib/logger";

import type { CompileEntry, CompileLlm } from "./compile";
import type { ProjectProfile } from "./profile";
import {
  buildInvariantSystemPrompt,
  buildInvariantUserPrompt,
  parseInvariantAnswer,
  type InvariantAnswer,
} from "./prompts";
import { CITATION_LINE_TOLERANCE } from "./validator";

export const MAX_INVARIANTS = 15;

export type InvariantCitation = { file: string; line: number; quote: string };

export type InvariantRejection = { title: string; reason: string };

export type ExtractInvariantsResult = {
  entries: CompileEntry[];
  rejected: InvariantRejection[];
  /** Why no invariant was extracted at all (no docs, budget, call or parse error). */
  skipped: "NO_DOCS" | "BUDGET" | "LLM_ERROR" | "UNPARSEABLE" | null;
};

/** `"INV-" + sha8(file + ":" + quote)`: stable while the cited text stays. */
export function invariantCheckKey(file: string, quote: string): string {
  const digest = createHash("sha256").update(`${normalizePath(file)}:${quote.trim()}`).digest("hex");
  return `INV-${digest.slice(0, 8)}`;
}

/** The quote exists verbatim within ±3 lines of `line` in the profile's copy of `file`. */
export function verifyInvariantCitation(citation: InvariantCitation, docs: Record<string, string>): boolean {
  const text = docs[normalizePath(citation.file)];
  const quote = citation.quote.trim();
  if (text === undefined || quote === "" || !Number.isInteger(citation.line) || citation.line < 1) return false;
  const lines = text.split(/\r?\n/);
  if (citation.line > lines.length) return false;
  const from = Math.max(0, citation.line - 1 - CITATION_LINE_TOLERANCE);
  const to = Math.min(lines.length, citation.line + CITATION_LINE_TOLERANCE);
  return lines.slice(from, to).join("\n").includes(quote);
}

export async function extractInvariants(input: {
  profile: ProjectProfile;
  domains: AuditDomain[];
  llm: CompileLlm;
}): Promise<ExtractInvariantsResult> {
  if (Object.keys(input.profile.docs).length === 0) return { entries: [], rejected: [], skipped: "NO_DOCS" };

  const outcome = await input.llm.call(
    buildInvariantSystemPrompt(MAX_INVARIANTS),
    buildInvariantUserPrompt({ profile: input.profile, domains: input.domains }),
    "invariants"
  );
  if (outcome.kind === "budget") return { entries: [], rejected: [], skipped: "BUDGET" };
  if (outcome.kind === "error") return { entries: [], rejected: [], skipped: "LLM_ERROR" };

  const parsed = parseInvariantAnswer(outcome.content);
  if (!parsed.ok) {
    log.warn("[Checklist] invariant answer rejected", { reason: parsed.reason });
    return { entries: [], rejected: [], skipped: "UNPARSEABLE" };
  }
  return { ...invariantsToEntries(parsed.value, input.profile, input.domains), skipped: null };
}

/** Pure: checks each answered invariant and turns the accepted ones into compile entries. */
export function invariantsToEntries(
  answers: InvariantAnswer[],
  profile: ProjectProfile,
  domains: AuditDomain[]
): { entries: CompileEntry[]; rejected: InvariantRejection[] } {
  const entries: CompileEntry[] = [];
  const rejected: InvariantRejection[] = [];
  const seen = new Set<string>();

  for (const answer of answers) {
    if (entries.length >= MAX_INVARIANTS) {
      rejected.push({ title: answer.title, reason: `over the cap of ${MAX_INVARIANTS} invariants` });
      continue;
    }
    const domain = answer.domain ?? (domains.length === 1 ? domains[0] : null);
    if (!domain || !domains.includes(domain)) {
      rejected.push({ title: answer.title, reason: `domain ${answer.domain ?? "(missing)"} is not one of ${domains.join(", ")}` });
      continue;
    }
    const citation = {
      file: normalizePath(answer.citation.file),
      line: answer.citation.line,
      quote: answer.citation.quote.trim(),
    };
    if (!verifyInvariantCitation(citation, profile.docs)) {
      rejected.push({
        title: answer.title,
        reason: `citation ${citation.file}:${citation.line} not found verbatim in the project's docs`,
      });
      continue;
    }
    const checkKey = invariantCheckKey(citation.file, citation.quote);
    if (seen.has(checkKey)) {
      rejected.push({ title: answer.title, reason: `duplicate of ${checkKey}` });
      continue;
    }
    seen.add(checkKey);
    entries.push({
      checkKey,
      origin: "INVARIANT",
      catalogId: null,
      catalogVersion: null,
      domain,
      intent: answer.title,
      criterion: answer.criterion,
      severity: answer.severity,
      standardRefs: [],
      allowedLiterals: [],
      bindingSpec: null,
      fallbackQuestion: `Does this element respect the project's own rule: ${answer.criterion}`,
      sourceCitation: citation,
    });
  }

  if (rejected.length > 0) {
    log.info("[Checklist] invariants rejected", { count: rejected.length, rejected });
  }
  return { entries, rejected };
}
