import { Prisma, type AuditDomain } from "@/generated/prisma";
import type { ClaudeKeySource } from "@/lib/audit/anthropic-key";
import type { AuditEngine } from "@/lib/audit/backend";
import { AuditCanceledError, rethrowIfCanceled } from "@/lib/audit/cancellation";
import { isCliEngine } from "@/lib/audit/engine-helpers";
import { priceOpenRouterCall } from "@/lib/audit/openrouter-pricing";
import { sendQualityPrompt } from "@/lib/audit/quality-llm";
import { getQualityModel } from "@/lib/audit/models";
import { validateEnv } from "@/lib/env";
import { log } from "@/lib/logger";
import { estimateCost } from "@/lib/usage/pricing";
import { recordUsage } from "@/lib/usage/record";
import { CallCap, ReviewerBudget } from "@/lib/audit/refinement/reviewer/budget";
import { buildMatchSystemPrompt, buildMatchUserPrompt } from "./match-prompt";
import { getMatchCacheKey, readMatchCache, writeMatchCache } from "./match-cache";

// Pre-flight budget estimate only; telemetry uses real token usage.
const MATCH_BUDGET_ESTIMATE_INPUT_TOKENS = 700;
const MATCH_BUDGET_ESTIMATE_OUTPUT_TOKENS = 80;

export interface SemanticFresh {
  id: string;
  lineageKey: string;
  domain: AuditDomain;
  auditResultId?: string;
  filePath?: string | null;
  title: string;
  description: string;
}

export interface SemanticPrev {
  id: string;
  domain: AuditDomain;
  filePath?: string | null;
  title: string;
  description: string;
}

export interface SemanticMatchRequest {
  fresh: SemanticFresh;
  candidates: SemanticPrev[];
  previousRunId: string;
  usage?: { userId?: string; projectId?: string; auditRunId?: string };
}

export interface SemanticMatchResponse {
  ok: boolean;
  matchedPreviousId: string | null;
  costUsd: Prisma.Decimal;
}

export type SemanticMatchRequester = (
  req: SemanticMatchRequest
) => Promise<SemanticMatchResponse>;

export interface SemanticMatchContext {
  previousRunId: string;
  /** Defaults to env `AUDIT_RECONCILE_MATCH_BUDGET_USD`. */
  budgetUsd?: number;
  usage?: { userId?: string; projectId?: string; auditRunId?: string };
  /** Repo working dir, used when the audit engine is a local CLI. */
  repoPath: string;
  /** The run's engine, so the match call routes like the audit (not the global backend). */
  engine?: AuditEngine;
  /** Engine model for multi-model engines such as OpenRouter. */
  model?: string;
  /**
   * Key source for the API path. When `keySource === "byok"` the match call runs
   * on the user's key and is recorded as $0 platform spend (same as CLI).
   */
  keyConfig?: { keySource: ClaudeKeySource; apiKey?: string };
  /** Injectable for tests; defaults to the engine-routed requester. */
  requestMatch?: SemanticMatchRequester;
  heartbeat?: () => Promise<void>;
  /**
   * The run's cancellation signal. It reaches every match call, and once it is
   * aborted no further call is sent: the match stops with AuditCanceledError.
   */
  signal?: AbortSignal;
}

export interface SemanticMatch {
  freshId: string;
  previousId: string;
}

export interface SemanticMatchResult {
  matches: SemanticMatch[];
  /** Fresh findings left unmatched because the budget ran out (treated as NEW). */
  droppedDueToBudget: number;
  /** Fresh findings left unmatched because the call cap was reached (treated as NEW). */
  unmatchedDueToCallCap: number;
  costUsd: string;
}

/**
 * LLM-backed semantic match step for residual fresh findings the deterministic
 * matcher could not place. Only residual findings hit the model;
 * candidates are restricted to the same domain to bound the prompt and raise
 * precision. Cached per `(freshKey, previousRunId)` so re-queues don't re-bill,
 * and capped by `AUDIT_RECONCILE_MATCH_BUDGET_USD` — work beyond the budget is
 * left unmatched (→ NEW) and the dropped count is logged (no silent cap).
 * `AUDIT_RECONCILE_MATCH_MAX_CALLS` caps the live calls on every engine the
 * same way.
 */
export async function matchSemantic(
  residualFresh: SemanticFresh[],
  residualPrev: SemanticPrev[],
  ctx: SemanticMatchContext
): Promise<SemanticMatchResult> {
  const matches: SemanticMatch[] = [];
  if (residualFresh.length === 0 || residualPrev.length === 0) {
    return { matches, droppedDueToBudget: 0, unmatchedDueToCallCap: 0, costUsd: "0" };
  }

  const requester =
    ctx.requestMatch ??
    buildSemanticRequester(ctx.repoPath, ctx.engine, ctx.keyConfig, ctx.model, ctx.signal);
  const budget = new ReviewerBudget(
    ctx.budgetUsd ?? validateEnv().AUDIT_RECONCILE_MATCH_BUDGET_USD
  );
  // The budget caps PLATFORM spend only. CLI ($0) and BYOK-API (user's key,
  // recorded as $0 platform spend) cost the platform nothing, so they must not
  // be gated — same key-source signal as the recordUsage override below and as
  // rescan.ts. A $0 run never trips the managed budget.
  const useLocalCli = isCliEngine(ctx.engine);
  const managedSpend = !useLocalCli && ctx.keyConfig?.keySource !== "byok";
  // The call cap bounds every engine and key source, CLI and BYOK included.
  const maxCalls = validateEnv().AUDIT_RECONCILE_MATCH_MAX_CALLS;
  const callCap = new CallCap(maxCalls);
  const qualityModel = getQualityModel();
  const estimate = estimateCost(
    qualityModel,
    MATCH_BUDGET_ESTIMATE_INPUT_TOKENS,
    MATCH_BUDGET_ESTIMATE_OUTPUT_TOKENS
  );

  const prevByDomain = new Map<AuditDomain, SemanticPrev[]>();
  for (const prev of residualPrev) {
    const bucket = prevByDomain.get(prev.domain);
    if (bucket) bucket.push(prev);
    else prevByDomain.set(prev.domain, [prev]);
  }

  const consumedPrev = new Set<string>();
  let dropped = 0;
  let unmatchedDueToCallCap = 0;
  let totalCost = new Prisma.Decimal(0);

  for (let index = 0; index < residualFresh.length; index += 1) {
    if (ctx.signal?.aborted) throw new AuditCanceledError();
    if (ctx.heartbeat && index > 0 && index % 5 === 0) {
      await ctx.heartbeat();
    }

    const fresh = residualFresh[index]!;
    const candidates = (prevByDomain.get(fresh.domain) ?? []).filter(
      (candidate) => !consumedPrev.has(candidate.id)
    );
    if (candidates.length === 0) continue; // no candidates → NEW

    const cacheKey = getMatchCacheKey({
      freshKey: fresh.lineageKey,
      previousRunId: ctx.previousRunId,
    });
    const cached = await readMatchCache(cacheKey);
    if (cached) {
      if (
        cached.matchedPreviousId &&
        !consumedPrev.has(cached.matchedPreviousId) &&
        candidates.some((candidate) => candidate.id === cached.matchedPreviousId)
      ) {
        matches.push({ freshId: fresh.id, previousId: cached.matchedPreviousId });
        consumedPrev.add(cached.matchedPreviousId);
      }
      continue;
    }

    // Cache hits above are free; only live managed-key model calls draw down the
    // budget. CLI/BYOK ($0 platform spend) bypass the budget entirely. Once the
    // call cap has stopped the calls, the rest count against the cap, not the
    // budget.
    const callCapReached = unmatchedDueToCallCap > 0;
    if (!callCapReached && managedSpend && !budget.claim(estimate)) {
      dropped += 1;
      continue;
    }
    // Every live call, on every engine, draws on the call cap. Past it the
    // finding stays unmatched (→ NEW), as past the budget.
    if (!callCap.claim()) {
      unmatchedDueToCallCap += 1;
      continue;
    }

    const response = await requester({
      fresh,
      candidates,
      previousRunId: ctx.previousRunId,
      usage: ctx.usage,
    });
    totalCost = totalCost.plus(response.costUsd);

    if (!response.ok) continue;

    const matchedId = response.matchedPreviousId;
    if (
      matchedId &&
      !consumedPrev.has(matchedId) &&
      candidates.some((candidate) => candidate.id === matchedId)
    ) {
      matches.push({ freshId: fresh.id, previousId: matchedId });
      consumedPrev.add(matchedId);
      await writeMatchCache(cacheKey, { matchedPreviousId: matchedId });
    } else {
      await writeMatchCache(cacheKey, { matchedPreviousId: null });
    }
  }

  if (dropped > 0) {
    log.warn("[ReconcileMatch] semantic match budget exhausted; residual treated as NEW", {
      previousRunId: ctx.previousRunId,
      droppedDueToBudget: dropped,
    });
  }
  if (unmatchedDueToCallCap > 0) {
    log.warn("[ReconcileMatch] semantic match call cap reached; residual treated as NEW", {
      previousRunId: ctx.previousRunId,
      unmatchedDueToCallCap,
      maxCalls,
    });
  }

  return {
    matches,
    droppedDueToBudget: dropped,
    unmatchedDueToCallCap,
    costUsd: totalCost.toString(),
  };
}

function buildSemanticRequester(
  repoPath: string,
  engine?: AuditEngine,
  keyConfig?: { keySource: ClaudeKeySource; apiKey?: string },
  model?: string,
  signal?: AbortSignal
): SemanticMatchRequester {
  return async ({ fresh, candidates, usage }) => {
    try {
      const qualityModel = getQualityModel();
      const { response, viaCli } = await sendQualityPrompt(
        buildMatchSystemPrompt(),
        buildMatchUserPrompt(fresh, candidates),
        {
          apiModel: qualityModel,
          model,
          repoPath,
          engine,
          apiTimeoutMs: 30_000,
          cliTimeoutMs: 60_000,
          // The titles and descriptions in the prompt are the only input.
          cliTools: [],
          keySource: keyConfig?.keySource,
          apiKey: keyConfig?.apiKey,
          signal,
        }
      );

      const platformPays = !viaCli && keyConfig?.keySource !== "byok";
      const billable =
        platformPays && (response.inputTokens > 0 || response.outputTokens > 0);
      // The call is already paid, so its OpenRouter price never throws: a model
      // with no OpenRouter price gets the conservative price, flagged on the row.
      const openRouterPrice =
        billable && engine === "openrouter"
          ? await priceOpenRouterCall(
              response.model ?? model ?? qualityModel,
              response.inputTokens,
              response.outputTokens
            )
          : null;
      const costUsd = !billable
        ? new Prisma.Decimal(0)
        : openRouterPrice
          ? new Prisma.Decimal(openRouterPrice.costUsd)
          : estimateCost(
              qualityModel,
              response.inputTokens,
              response.outputTokens,
              response.cacheReadInputTokens ?? 0,
              response.cacheCreationInputTokens ?? 0
            );

      // CLI engines record with costUsdOverride: 0 (real tokens, no cap consumption).
      if (usage?.userId) {
        await recordUsage({
          userId: usage.userId,
          projectId: usage.projectId,
          auditRunId: usage.auditRunId,
          auditResultId: fresh.auditResultId,
          model: response.model || qualityModel,
          kind: "RECONCILE_MATCH",
          inputTokens: response.inputTokens,
          outputTokens: response.outputTokens,
          cacheReadTokens: response.cacheReadInputTokens,
          cacheCreationTokens: response.cacheCreationInputTokens,
          costUsdOverride:
            viaCli || keyConfig?.keySource === "byok"
              ? 0
              : engine === "openrouter"
                ? costUsd
                : undefined,
          ...(openRouterPrice?.pricingFallback ? { metadata: { pricingFallback: true } } : {}),
        });
      }

      const candidateIds = new Set(candidates.map((candidate) => candidate.id));
      const matchedPreviousId = parseMatchedId(response.content, candidateIds);

      return { ok: true, matchedPreviousId, costUsd };
    } catch (error) {
      // A canceled call is not a failed match.
      rethrowIfCanceled(error, signal);
      log.warn("[ReconcileMatch] semantic match call failed", {
        freshId: fresh.id,
        reason: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, matchedPreviousId: null, costUsd: new Prisma.Decimal(0) };
    }
  };
}

function parseMatchedId(content: string, candidateIds: Set<string>): string | null {
  const parsed = JSON.parse(extractJsonObject(content)) as { matchedId?: string | null };
  const matchedId = typeof parsed.matchedId === "string" ? parsed.matchedId.trim() : null;
  // Defense against hallucinated ids: only accept a real candidate id.
  return matchedId && candidateIds.has(matchedId) ? matchedId : null;
}

// Sonnet wraps JSON in ```json ... ``` fences, and CLI engines may add prose
// around it — strip fences, then fall back to the outermost { ... } object.
function extractJsonObject(content: string): string {
  const trimmed = content.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  const unfenced = fenced ? fenced[1]!.trim() : trimmed;
  if (unfenced.startsWith("{")) return unfenced;
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  return start !== -1 && end > start ? unfenced.slice(start, end + 1) : unfenced;
}
