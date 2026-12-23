import type { FindingSeverity, ReviewerVerdict } from "@/generated/prisma";
import type { ClaudeKeySource } from "@/lib/audit/anthropic-key";
import type { AuditEngine } from "@/lib/audit/backend";
import { rethrowIfCanceled } from "@/lib/audit/cancellation";
import { getQualityModel } from "@/lib/audit/models";
import { priceOpenRouterCall } from "@/lib/audit/openrouter-pricing";
import { sendQualityPrompt } from "@/lib/audit/quality-llm";
import { log } from "@/lib/logger";
import { recordUsage } from "@/lib/usage/record";
import {
  buildReviewerBatchSystemPrompt,
  buildReviewerUserPrompt,
  type ReviewerPromptFinding,
} from "./prompt";

export interface ReviewerBatchResult {
  findingId: string;
  verdict: ReviewerVerdict;
  reason: string;
  citation: string | null;
  reviewedSeverity: FindingSeverity | null;
}

/** Key source for the reviewer's API path. CLI engines ignore it. */
export interface ReviewerKeyConfig {
  keySource: ClaudeKeySource;
  apiKey?: string;
}

export interface ReviewerBatchResponse {
  ok: boolean;
  /** True when the call ran via a local CLI engine — $0 platform cost (B2 signal). */
  viaCli: boolean;
  results: ReviewerBatchResult[];
  modelVersion: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/**
 * The ledger cost of a quality call that already ran. CLI and BYOK calls cost
 * the platform nothing; an OpenRouter call is priced at OpenRouter prices and
 * never throws (`pricingFallback` marks the conservative price); any other call
 * is left to `recordUsage`'s pricing table (`undefined`).
 */
export async function resolveUsageCostOverride(args: {
  viaCli: boolean;
  keySource?: ClaudeKeySource;
  engine?: AuditEngine;
  requestedModel?: string;
  responseModel?: string;
  fallbackModel: string;
  inputTokens: number;
  outputTokens: number;
}): Promise<{ costUsdOverride: number | undefined; pricingFallback: boolean }> {
  if (args.viaCli || args.keySource === "byok") {
    return { costUsdOverride: 0, pricingFallback: false };
  }

  if (args.engine !== "openrouter") {
    return { costUsdOverride: undefined, pricingFallback: false };
  }

  const billedModel =
    args.responseModel ?? args.requestedModel ?? args.fallbackModel;
  const price = await priceOpenRouterCall(
    billedModel,
    args.inputTokens,
    args.outputTokens
  );

  return { costUsdOverride: price.costUsd, pricingFallback: price.pricingFallback };
}

export async function reviewFindingsBatch(
  findings: ReviewerPromptFinding[],
  usageContext:
    | {
        userId?: string;
        projectId?: string;
        auditRunId?: string;
      }
    | undefined,
  repoPath: string,
  engine?: AuditEngine,
  keyConfig?: ReviewerKeyConfig,
  model?: string,
  signal?: AbortSignal
): Promise<ReviewerBatchResponse> {
  try {
    const qualityModel = getQualityModel();
    const { response, viaCli } = await sendQualityPrompt(
      buildReviewerBatchSystemPrompt(),
      buildReviewerUserPrompt(findings),
      {
        apiModel: qualityModel,
        model,
        repoPath,
        engine,
        apiTimeoutMs: 30_000,
        cliTimeoutMs: 60_000,
        cliMaxTurns: 2,
        // Option A+: findings reaching this call already carry
        // deterministic evidence (evidence.reviewer_evidence_backfill) or a
        // real codeSnippet — the snippet in the prompt is the sole evidence,
        // so the CLI no longer needs filesystem tools to fetch its own.
        cliTools: [],
        keySource: keyConfig?.keySource,
        apiKey: keyConfig?.apiKey,
        signal,
      }
    );

    if (usageContext?.userId) {
      const { costUsdOverride, pricingFallback } = await resolveUsageCostOverride({
        viaCli,
        keySource: keyConfig?.keySource,
        engine,
        requestedModel: model,
        responseModel: response.model,
        fallbackModel: qualityModel,
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
      });

      await recordUsage({
        userId: usageContext.userId,
        projectId: usageContext.projectId,
        auditRunId: usageContext.auditRunId,
        model: response.model,
        kind: "REFINEMENT_REVIEWER",
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
        cacheReadTokens: response.cacheReadInputTokens,
        cacheCreationTokens: response.cacheCreationInputTokens,
        costUsdOverride,
        metadata: {
          findingCount: findings.length,
          ...(pricingFallback ? { pricingFallback: true } : {}),
        },
      });
    }

    return {
      ok: true,
      viaCli,
      results: safeParseReviewerBatchJson(response.content, findings),
      modelVersion: response.model || qualityModel,
      inputTokens: response.inputTokens ?? 0,
      outputTokens: response.outputTokens ?? 0,
      cacheReadTokens: response.cacheReadInputTokens ?? 0,
      cacheCreationTokens: response.cacheCreationInputTokens ?? 0,
    };
  } catch (error) {
    // A cancel is not a failed batch: it stops the refinement.
    rethrowIfCanceled(error, signal);
    const reason = error instanceof Error ? error.message : String(error);
    log.warn("[RefinementReviewer] batch review failed", {
      findingIds: findings.map((finding) => finding.findingId),
      reason,
    });
    return {
      ok: false,
      viaCli: false,
      results: [],
      modelVersion: getQualityModel(),
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    };
  }
}

type ReviewerSnippet = Pick<ReviewerPromptFinding, "snippet" | "sourceLength">;

// Cache entries can predate the current evidence rules. Treat them exactly
// like fresh model decisions, including the severity used for scoring.
export function validateReviewerDecision(
  parsed: { verdict?: unknown; reason?: unknown; citation?: unknown; reviewedSeverity?: unknown },
  evidence: ReviewerSnippet | undefined
): Omit<ReviewerBatchResult, "findingId"> {
  const citation = typeof parsed.citation === "string" ? parsed.citation.trim() || null : null;
  const cited = isCitationInSnippet(citation, evidence);
  const verdictRaw =
    typeof parsed.verdict === "string" ? parsed.verdict.toUpperCase() : "UNCERTAIN";
  const verdict: ReviewerVerdict =
    verdictRaw === "VERIFIED" || verdictRaw === "CONTRADICTED"
      ? (verdictRaw as ReviewerVerdict)
      : "UNCERTAIN";

  const reviewedSeverity =
    typeof parsed.reviewedSeverity === "string" &&
    ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"].includes(
      parsed.reviewedSeverity.toUpperCase()
    )
      ? (parsed.reviewedSeverity.toUpperCase() as FindingSeverity)
      : null;

  return {
    verdict: cited ? verdict : "UNCERTAIN",
    reason: (typeof parsed.reason === "string" && parsed.reason.trim()) || "Reviewer returned no reason",
    citation,
    reviewedSeverity: cited ? reviewedSeverity : null,
  };
}

/** Match only the source part of the snippet, ignoring differences in whitespace. */
export function isCitationInSnippet(
  citation: string | null,
  evidence: ReviewerSnippet | undefined
): boolean {
  if (!evidence || !citation?.trim()) return false;
  const source = evidence.snippet.slice(0, evidence.sourceLength);
  return normalizeWhitespace(source).includes(normalizeWhitespace(citation));
}

function safeParseReviewerBatchJson(
  content: string,
  findings: ReviewerPromptFinding[]
): ReviewerBatchResult[] {
  const parsed = JSON.parse(stripMarkdownFences(content)) as {
    results?: Array<{
      findingId?: string;
      verdict?: string;
      reason?: string;
      citation?: string | null;
      reviewedSeverity?: string | null;
    }>;
  };

  if (!Array.isArray(parsed.results)) {
    throw new Error("Reviewer batch response missing results array");
  }

  const snippetById = new Map(findings.map((finding) => [finding.findingId, finding]));

  return parsed.results.map((item) => {
    const findingId = typeof item.findingId === "string" ? item.findingId.trim() : "";
    return { findingId, ...validateReviewerDecision(item, snippetById.get(findingId)) };
  });
}

// Sonnet wraps JSON in ```json ... ``` fences despite prompt instructions, and
// CLI engines may add prose around it — strip fences, then fall back to the
// outermost { ... } object. Both are real causes of "failed" calls.
function stripMarkdownFences(content: string): string {
  const trimmed = content.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  const unfenced = fenced ? fenced[1].trim() : trimmed;
  if (unfenced.startsWith("{")) return unfenced;
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  return start !== -1 && end > start ? unfenced.slice(start, end + 1) : unfenced;
}

function normalizeWhitespace(value: string) {
  return value.replace(/\s+/g, " ").trim();
}
