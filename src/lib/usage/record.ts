import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";
import { FALLBACK_MODEL, estimateCost, isKnownModel } from "@/lib/usage/pricing";
import {
  newUsageRowId,
  pushToUsageDlq,
  usageRowLogFields,
  type UsageDlqRecord,
} from "@/lib/usage/dlq";
import { Prisma } from "@/generated/prisma";

export type ApiUsageKind =
  | "AUDIT"
  | "PROMPT_GENERATION"
  | "PROMPT_ADAPTATION"
  | "REFINEMENT_REVIEWER"
  | "RECONCILE_MATCH"
  | "DOMAIN_MATCH"
  | "RECONCILE_RESCAN"
  | "PHASE_DETECT"
  | "OTHER";

// Warning: updateMany() replaces the full JSON column. Future writers that need
// to preserve existing metadata must do a read-merge-write instead.
export interface ApiUsageMetadata extends Prisma.InputJsonObject {
  // claude_cli only: the total_cost_usd the CLI reports, which is what the call
  // would cost on the API. The subscription bills no such amount, so the row's
  // costUsd is 0 and this figure is information only. No reader sums it.
  equivalentCostUsd?: number;
  lostWork?: true;
  trigger?: "runner_retry" | "watchdog_requeue" | "reconcile" | "manual_recheck";
  retryAttempt?: number;
  reason?: string;
  domain?: string;
  batch?: number;
  findingCount?: number;
  // The model had no price, or the price could not be computed or was invalid,
  // so the row carries the price of FALLBACK_MODEL (usage/pricing.ts), the
  // dearest model in the table. A model priced above it is under-counted.
  pricingFallback?: true;
}

export interface RecordUsageParams {
  userId: string;
  projectId?: string;
  auditRunId?: string;
  auditResultId?: string;
  model: string;
  kind: ApiUsageKind;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsdOverride?: Prisma.Decimal | number;
  metadata?: ApiUsageMetadata;
}

interface PricedRow {
  costUsd: Prisma.Decimal;
  metadata?: ApiUsageMetadata;
}

// A price is usable when it is finite and not negative. Prisma.Decimal accepts
// NaN and Infinity, so the check is explicit.
function isUsableCost(cost: Prisma.Decimal): boolean {
  return cost.isFinite() && !cost.lessThan(0);
}

// The caller's override, else the model's price. Null when the model has no
// price: estimateCost would price it at FALLBACK_MODEL without a flag.
function rowCost(params: RecordUsageParams): Prisma.Decimal | null {
  if (params.costUsdOverride !== undefined) {
    return new Prisma.Decimal(params.costUsdOverride);
  }
  if (!isKnownModel(params.model)) return null;
  return estimateCost(
    params.model,
    params.inputTokens,
    params.outputTokens,
    params.cacheReadTokens,
    params.cacheCreationTokens
  );
}

/**
 * The row's cost. A pricing error never loses the row: a model with no price,
 * or an override or a computed cost that throws or is not a usable price, falls
 * back to the conservative price, and the row says so in
 * `metadata.pricingFallback`.
 */
function priceRow(params: RecordUsageParams): PricedRow {
  let reason: string;
  try {
    const cost = rowCost(params);
    if (cost !== null && isUsableCost(cost)) {
      return { costUsd: cost, metadata: params.metadata };
    }
    reason = cost === null ? "model has no price" : `unusable cost ${cost.toString()}`;
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }

  log.warn("usage_pricing_fallback", {
    model: params.model,
    kind: params.kind,
    reason,
    fallbackModel: FALLBACK_MODEL,
  });
  return {
    costUsd: estimateCost(
      FALLBACK_MODEL,
      params.inputTokens,
      params.outputTokens,
      params.cacheReadTokens,
      params.cacheCreationTokens
    ),
    metadata: { ...params.metadata, pricingFallback: true },
  };
}

export async function recordUsage(params: RecordUsageParams): Promise<void> {
  // Both exist before the first write: a parked copy of the row keeps them, so a
  // replay writes the same row, in the 30-day cycle of the call.
  const id = newUsageRowId();
  const createdAt = new Date();
  const { costUsd, metadata } = priceRow(params);

  try {
    await prisma.apiUsage.create({
      data: {
        id,
        userId: params.userId,
        projectId: params.projectId,
        auditRunId: params.auditRunId,
        auditResultId: params.auditResultId,
        model: params.model,
        kind: params.kind,
        inputTokens: params.inputTokens,
        outputTokens: params.outputTokens,
        cacheReadTokens: params.cacheReadTokens,
        cacheCreationTokens: params.cacheCreationTokens,
        costUsd,
        metadata,
        createdAt,
      },
    });
  } catch (error) {
    // Never block the audit on a ledger write failure, but never lose the row
    // silently either: park it on the Redis DLQ, which the retention worker
    // drains back into api_usage, and log the full row once. pushToUsageDlq is
    // itself best-effort and never throws, so recordUsage stays fire-and-forget
    // even when both the DB and Redis are down.
    const record: UsageDlqRecord = {
      id,
      createdAt: createdAt.toISOString(),
      attempts: 0,
      userId: params.userId,
      projectId: params.projectId ?? null,
      auditRunId: params.auditRunId ?? null,
      auditResultId: params.auditResultId ?? null,
      model: params.model,
      kind: params.kind,
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      cacheReadTokens: params.cacheReadTokens ?? null,
      cacheCreationTokens: params.cacheCreationTokens ?? null,
      costUsd: costUsd.toString(),
      metadata: metadata ?? null,
    };
    log.warn("usage_write_failure", {
      error: error instanceof Error ? error.message : String(error),
      ...usageRowLogFields(record),
    });

    await pushToUsageDlq(record);
  }
}
