import type { AuditDomain } from "@/generated/prisma";
import { recordUsage, type ApiUsageMetadata } from "@/lib/usage/record";
import { KeyInvalidError, type ClaudeKeySource } from "./anthropic-key";
import { isCliEngine, type AuditEngine } from "./engine-helpers";
import { OpenRouterLoopError } from "./openrouter-loop";
import { priceOpenRouterCall } from "./openrouter-pricing";
import { SdkLoopError } from "./sdk-loop";

/** The failed attempt: who pays for it and where its ledger row belongs. */
export interface LostWorkContext {
  userId: string;
  projectId: string;
  auditRunId: string;
  /**
   * The result the attempt belongs to. A failed attempt usually wrote none, and
   * then the row has none, so the continue path never re-tags it.
   */
  auditResultId: string | null;
  domain: AuditDomain;
  engine: AuditEngine;
  /** The run's model. The row uses it only when the attempt names no model. */
  model: string | null;
  keySource: ClaudeKeySource;
  /** The runner's attempt number for this domain, from 1. */
  retryAttempt: number;
}

/** The usage a failed attempt already paid for, and the price list that bills it. */
interface PaidUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  priceList: "anthropic" | "openrouter";
}

function paidUsageOf(error: unknown): PaidUsage | null {
  if (error instanceof SdkLoopError || error instanceof KeyInvalidError) {
    const partial = error.partialResult;
    if (!partial) return null;
    return {
      model: partial.model,
      inputTokens: partial.inputTokens,
      outputTokens: partial.outputTokens,
      cacheReadTokens: partial.cacheReadInputTokens,
      cacheCreationTokens: partial.cacheCreationInputTokens,
      priceList: "anthropic",
    };
  }
  if (error instanceof OpenRouterLoopError) {
    const partial = error.partialResult;
    if (!partial) return null;
    // The OpenRouter loop reports no cache tokens.
    return {
      model: partial.model,
      inputTokens: partial.inputTokens,
      outputTokens: partial.outputTokens,
      priceList: "openrouter",
    };
  }
  return null;
}

function hasTokens(usage: PaidUsage): boolean {
  return (
    usage.inputTokens > 0 ||
    usage.outputTokens > 0 ||
    (usage.cacheReadTokens ?? 0) > 0 ||
    (usage.cacheCreationTokens ?? 0) > 0
  );
}

function retryReasonOf(error: unknown): NonNullable<ApiUsageMetadata["reason"]> {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("timeout")) return "timeout";
  if (message.includes("exited with code null")) return "exit_null";
  if (message.includes("429") || /rate/i.test(message)) return "rate_limit";
  return "other";
}

/**
 * Records the usage a failed engine attempt already paid for, as one `lostWork`
 * row. Call it once per failed attempt, before any cancel handling, so a
 * canceled attempt is billed too. An error with no partial result, or a partial
 * result with zero tokens, writes nothing.
 *
 * The payer and the price follow the engine: BYOK and the CLI engines cost the
 * platform 0, an OpenRouter attempt is priced by OpenRouter, and an Anthropic
 * attempt is priced from the table in `recordUsage`.
 *
 * It never throws: the price lookup and the ledger write never throw, so the
 * caller's error is the one that propagates.
 */
export async function recordLostWork(error: unknown, ctx: LostWorkContext): Promise<void> {
  const usage = paidUsageOf(error);
  if (!usage || !hasTokens(usage)) return;

  const model = usage.model || ctx.model || "";
  let costUsdOverride: number | undefined;
  let pricingFallback = false;
  if (ctx.keySource === "byok" || isCliEngine(ctx.engine)) {
    costUsdOverride = 0;
  } else if (usage.priceList === "openrouter") {
    const price = await priceOpenRouterCall(model, usage.inputTokens, usage.outputTokens);
    costUsdOverride = price.costUsd;
    pricingFallback = price.pricingFallback;
  }

  const metadata: ApiUsageMetadata = {
    lostWork: true,
    trigger: "runner_retry",
    retryAttempt: ctx.retryAttempt,
    reason: retryReasonOf(error),
    domain: ctx.domain,
    ...(pricingFallback ? { pricingFallback: true } : {}),
  };

  await recordUsage({
    userId: ctx.userId,
    projectId: ctx.projectId,
    auditRunId: ctx.auditRunId,
    ...(ctx.auditResultId ? { auditResultId: ctx.auditResultId } : {}),
    model,
    kind: "AUDIT",
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheCreationTokens: usage.cacheCreationTokens,
    costUsdOverride,
    metadata,
  });
}
