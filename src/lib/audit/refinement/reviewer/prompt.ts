import type { RefinedFindingState } from "../rules/types";

// v4 (Option A+): the snippet is now deterministic evidence
// (line-precise or whole-file backfill) instead of an LLM-fetched or
// self-referential one, and the CLI path no longer grants filesystem tools —
// bumping the version invalidates cached verdicts from the old tool-assisted
// regime (the Redis cache key already includes PROMPT_VERSION).
export const PROMPT_VERSION = "v4";

export function buildReviewerBatchSystemPrompt() {
  return [
    "You review audit findings against code evidence.",
    "The snippet provided for each finding is the ONLY evidence available — it was read directly from the repository; you have no tools and cannot fetch anything else.",
    'Return JSON only with shape {"results":[{"findingId","verdict","reason","citation","reviewedSeverity"}]}.',
    'verdict MUST be one of "VERIFIED", "CONTRADICTED", "UNCERTAIN" (uppercase).',
    "citation MUST be a verbatim substring from the provided snippet for that finding.",
    "Be conservative. If the snippet does not clearly support the finding, return UNCERTAIN or CONTRADICTED.",
    "Do not wrap the JSON in markdown code fences. Do not add any prose, commentary, or explanation outside the JSON object.",
  ].join(" ");
}

export function buildReviewerSingleSystemPrompt() {
  return [
    "You review one audit finding against code evidence.",
    "The snippet provided is the ONLY evidence available — it was read directly from the repository; you have no tools and cannot fetch anything else.",
    'Return JSON only with keys: verdict, reason, citation, reviewedSeverity.',
    'verdict MUST be one of "VERIFIED", "CONTRADICTED", "UNCERTAIN" (uppercase).',
    "citation MUST be a verbatim substring from the provided snippet.",
    "Be conservative. If the snippet does not clearly support the finding, return UNCERTAIN or CONTRADICTED.",
    "Do not wrap the JSON in markdown code fences. Do not add any prose, commentary, or explanation outside the JSON object.",
  ].join(" ");
}

export interface ReviewerPromptFinding {
  findingId: string;
  finding: RefinedFindingState;
  snippet: string;
  /** Source characters in the prompt, excluding any appended notice. */
  sourceLength?: number;
}

export function buildReviewerUserPrompt(findings: ReviewerPromptFinding[]) {
  return JSON.stringify(
    {
      findings: findings.map(({ findingId, finding, snippet }) => ({
        findingId,
        title: finding.title,
        severity: finding.severity,
        description: finding.description,
        filePath: finding.filePath,
        lineNumber: finding.lineNumber,
        snippet,
      })),
    },
    null,
    2
  );
}

export function buildSingleReviewerUserPrompt(
  finding: RefinedFindingState,
  snippet: string
) {
  return JSON.stringify(
    {
      finding: {
        title: finding.title,
        severity: finding.severity,
        description: finding.description,
        filePath: finding.filePath,
        lineNumber: finding.lineNumber,
      },
      snippet,
    },
    null,
    2
  );
}
