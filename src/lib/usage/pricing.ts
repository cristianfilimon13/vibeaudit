import { Prisma } from "@/generated/prisma";
import { log } from "@/lib/logger";

interface ModelPricing {
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
  cacheWritePerM: number;
}

export const MODEL_PRICING: Record<string, ModelPricing> = {
  "claude-sonnet-4-6": {
    inputPerM: 3,
    outputPerM: 15,
    cacheReadPerM: 0.3,
    cacheWritePerM: 3.75,
  },
  "claude-sonnet-4-20250514": {
    inputPerM: 3,
    outputPerM: 15,
    cacheReadPerM: 0.3,
    cacheWritePerM: 3.75,
  },
  "claude-opus-4-20250514": {
    inputPerM: 15,
    outputPerM: 75,
    cacheReadPerM: 1.5,
    cacheWritePerM: 18.75,
  },
  "claude-haiku-4-5-20251001": {
    inputPerM: 1,
    outputPerM: 5,
    cacheReadPerM: 0.1,
    cacheWritePerM: 1.25,
  },
};

export const FALLBACK_MODEL = "claude-opus-4-20250514";

export const P90_TOKENS = {
  AUDIT_PER_DOMAIN: { input: 60_000, output: 6_000 },
  PROMPT_GENERATION: { input: 30_000, output: 3_000 },
  PROMPT_ADAPTATION: { input: 20_000, output: 2_000 },
  // Initial estimate only. Recalibrate once usage ledger data exists.
  RECONCILE_RESCAN_PER_BATCH: { input: 40_000, output: 1_500 },
  // Initial estimate only. Recalibrate once usage ledger data exists.
  PHASE_DETECTION: { input: 30_000, output: 2_000 },
} as const;

function resolvePricing(model: string): ModelPricing {
  const direct = MODEL_PRICING[model];
  if (direct) return direct;
  log.warn("Unknown model in pricing table, using fallback", {
    model,
    fallback: FALLBACK_MODEL,
  });
  return MODEL_PRICING[FALLBACK_MODEL];
}

export function isKnownModel(model: string): boolean {
  return model in MODEL_PRICING;
}

export function estimateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadInputTokens = 0,
  cacheCreationInputTokens = 0
): Prisma.Decimal {
  const pricing = resolvePricing(model);
  const input = new Prisma.Decimal(inputTokens)
    .times(pricing.inputPerM)
    .dividedBy(1_000_000);
  const output = new Prisma.Decimal(outputTokens)
    .times(pricing.outputPerM)
    .dividedBy(1_000_000);
  const cacheRead = new Prisma.Decimal(cacheReadInputTokens)
    .times(pricing.cacheReadPerM)
    .dividedBy(1_000_000);
  const cacheWrite = new Prisma.Decimal(cacheCreationInputTokens)
    .times(pricing.cacheWritePerM)
    .dividedBy(1_000_000);
  return input.plus(output).plus(cacheRead).plus(cacheWrite);
}

export function computeNotionalCost(
  rows: Array<{
    model: string | null;
    inputTokens?: number | null;
    outputTokens?: number | null;
    cacheReadTokens?: number | null;
    cacheCreationTokens?: number | null;
  }>
): Prisma.Decimal {
  return rows.reduce((sum, row) => {
    if (!row.model || !isKnownModel(row.model)) return sum;
    return sum.plus(
      estimateCost(
        row.model,
        row.inputTokens ?? 0,
        row.outputTokens ?? 0,
        row.cacheReadTokens ?? 0,
        row.cacheCreationTokens ?? 0
      )
    );
  }, new Prisma.Decimal(0));
}
