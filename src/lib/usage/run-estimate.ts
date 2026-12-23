import { Prisma } from "@/generated/prisma";
import type { AuditEngine } from "@/lib/audit/engine-helpers";
import { defaultOpenRouterModelId } from "@/lib/audit/openrouter-models";
import { computeOpenRouterCost } from "@/lib/audit/openrouter-pricing";
import { prisma } from "@/lib/prisma";
import {
  DEFAULT_AUDIT_DOMAIN_COUNT,
  estimateJobCost,
  estimateRunOverheadCost,
} from "@/lib/usage/enforce";
import { computeNotionalCost, P90_TOKENS } from "@/lib/usage/pricing";

export type RunEstimateBasis = "model" | "history" | "history_tokens";

export interface RunEstimate {
  usdLow: number;
  usdHigh: number;
  usdEstimate: number;
  estimatedTokens: number;
  basis: RunEstimateBasis;
  isFirstRun: boolean;
}

const HISTORY_RUN_SAMPLE_SIZE = 5;
const HISTORY_RUN_LOOKBACK_LIMIT = 100;
const MODEL_BAND_RATIO = 0.5;
const HISTORY_BAND_RATIO = 0.25;

function decimalToNumber(value: Prisma.Decimal): number {
  return Number(value.toString());
}

function applyBand(usdEstimate: number, ratio: number): Pick<RunEstimate, "usdLow" | "usdHigh"> {
  return {
    usdLow: usdEstimate * (1 - ratio),
    usdHigh: usdEstimate * (1 + ratio),
  };
}

// Bands the historical base by `ratio`, then adds `overhead` as a flat term to all
// three figures. The ±ratio confidence band reflects variance in the historically
// measured audit body; run overhead (reviewer budget + reconcile/rescan batches) is a
// near-deterministic, budget-derived cost, so it must not be inflated by the band.
function applyBandThenOverhead(
  base: number,
  ratio: number,
  overhead: number
): Pick<RunEstimate, "usdLow" | "usdHigh" | "usdEstimate"> {
  return {
    usdLow: base * (1 - ratio) + overhead,
    usdEstimate: base + overhead,
    usdHigh: base * (1 + ratio) + overhead,
  };
}

function runOverhead(opts?: {
  comparative?: boolean;
  prevOpenFindingCount?: number;
}): number {
  return decimalToNumber(
    estimateRunOverheadCost({
      comparative: opts?.comparative ?? false,
      prevOpenFindingCount: opts?.prevOpenFindingCount,
    })
  );
}

export async function computeModelEstimate(opts?: {
  engine?: AuditEngine | null;
  model?: string;
  domainCount?: number;
  comparative?: boolean;
  prevOpenFindingCount?: number;
}): Promise<Omit<RunEstimate, "isFirstRun">> {
  const domainCount = opts?.domainCount ?? DEFAULT_AUDIT_DOMAIN_COUNT;
  const estimate =
    opts?.engine === "openrouter"
      ? (
          await computeOpenRouterCost(
            opts.model ?? defaultOpenRouterModelId(),
            P90_TOKENS.AUDIT_PER_DOMAIN.input * domainCount,
            P90_TOKENS.AUDIT_PER_DOMAIN.output * domainCount
          )
        ).plus(
          estimateRunOverheadCost({
            comparative: opts?.comparative ?? false,
            prevOpenFindingCount: opts?.prevOpenFindingCount,
          })
        )
      : estimateJobCost("AUDIT_FULL", { domainCount }).plus(
          estimateRunOverheadCost({
            comparative: opts?.comparative ?? false,
            prevOpenFindingCount: opts?.prevOpenFindingCount,
          })
        );
  const usdEstimate = decimalToNumber(estimate);
  const estimatedTokens =
    (P90_TOKENS.AUDIT_PER_DOMAIN.input + P90_TOKENS.AUDIT_PER_DOMAIN.output) *
    domainCount;

  return {
    ...applyBand(usdEstimate, MODEL_BAND_RATIO),
    usdEstimate,
    estimatedTokens,
    basis: "model",
  };
}

interface RunUsageAggregate {
  auditRunId: string;
  costUsd: Prisma.Decimal;
  tokens: number;
}

function tokenTotal(row: {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
}): number {
  return (
    (row.inputTokens ?? 0) +
    (row.outputTokens ?? 0) +
    (row.cacheReadTokens ?? 0) +
    (row.cacheCreationTokens ?? 0)
  );
}

export async function computeRunEstimate(
  projectId: string,
  opts?: {
    engine?: AuditEngine | null;
    model?: string;
    comparative?: boolean;
    prevOpenFindingCount?: number;
  }
): Promise<RunEstimate> {
  const historyWhere =
    opts?.engine === "openrouter"
      ? {
          projectId,
          status: "COMPLETED" as const,
          deletedAt: null,
          engine: "openrouter" as const,
          ...(opts.model ? { engineModel: opts.model } : {}),
        }
      : {
          projectId,
          status: "COMPLETED" as const,
          deletedAt: null,
        };

  const completedRuns = await prisma.auditRun.findMany({
    where: historyWhere,
    orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
    select: { id: true },
    take: HISTORY_RUN_LOOKBACK_LIMIT,
  });

  const isFirstRun = completedRuns.length === 0;
  if (isFirstRun) {
    return { ...(await computeModelEstimate(opts)), isFirstRun: true };
  }

  const runIds = completedRuns.map((run) => run.id);
  const usageByRun = await prisma.apiUsage.groupBy({
    by: ["auditRunId"],
    where: {
      projectId,
      auditRunId: { in: runIds },
      costUsd: { gt: new Prisma.Decimal(0) },
    },
    _sum: {
      costUsd: true,
      inputTokens: true,
      outputTokens: true,
      cacheReadTokens: true,
      cacheCreationTokens: true,
    },
  });

  const usageMap = new Map<string, RunUsageAggregate>();
  for (const row of usageByRun) {
    if (!row.auditRunId || !row._sum.costUsd) continue;
    usageMap.set(row.auditRunId, {
      auditRunId: row.auditRunId,
      costUsd: row._sum.costUsd,
      tokens: tokenTotal(row._sum),
    });
  }

  const positiveHistory = completedRuns
    .map((run) => usageMap.get(run.id))
    .filter((row): row is RunUsageAggregate => row !== undefined)
    .slice(0, HISTORY_RUN_SAMPLE_SIZE);

  if (positiveHistory.length === 0) {
    const tokenHistory = await prisma.apiUsage.groupBy({
      by: ["auditRunId", "model"],
      where: {
        projectId,
        auditRunId: { in: runIds },
      },
      _sum: {
        inputTokens: true,
        outputTokens: true,
        cacheReadTokens: true,
        cacheCreationTokens: true,
      },
    });

    const byRun = new Map<string, Prisma.Decimal>();
    const tokenCountByRun = new Map<string, number>();
    for (const row of tokenHistory) {
      if (!row.auditRunId) continue;
      const notional = computeNotionalCost([
        {
          model: row.model,
          inputTokens: row._sum.inputTokens,
          outputTokens: row._sum.outputTokens,
          cacheReadTokens: row._sum.cacheReadTokens,
          cacheCreationTokens: row._sum.cacheCreationTokens,
        },
      ]);
      const tokens = tokenTotal(row._sum);
      if (tokens <= 0 || notional.equals(0)) continue;
      byRun.set(row.auditRunId, (byRun.get(row.auditRunId) ?? new Prisma.Decimal(0)).plus(notional));
      tokenCountByRun.set(row.auditRunId, (tokenCountByRun.get(row.auditRunId) ?? 0) + tokens);
    }

    const tokenRows = completedRuns
      .map((run) => {
        const costUsd = byRun.get(run.id);
        const tokens = tokenCountByRun.get(run.id);
        if (!costUsd || !tokens) return null;
        return { auditRunId: run.id, costUsd, tokens };
      })
      .filter((row): row is RunUsageAggregate => row !== null)
      .slice(0, HISTORY_RUN_SAMPLE_SIZE);

    if (tokenRows.length === 0) {
      return { ...(await computeModelEstimate(opts)), isFirstRun: false };
    }

    const totalTokenCost = tokenRows.reduce(
      (sum, row) => sum.plus(row.costUsd),
      new Prisma.Decimal(0)
    );
    const totalHistoryTokens = tokenRows.reduce((sum, row) => sum + row.tokens, 0);
    const tokenUsdEstimate = decimalToNumber(totalTokenCost.dividedBy(tokenRows.length));

    return {
      ...applyBandThenOverhead(tokenUsdEstimate, HISTORY_BAND_RATIO, runOverhead(opts)),
      estimatedTokens: Math.round(totalHistoryTokens / tokenRows.length),
      basis: "history_tokens",
      isFirstRun: false,
    };
  }

  const totalCost = positiveHistory.reduce(
    (sum, row) => sum.plus(row.costUsd),
    new Prisma.Decimal(0)
  );
  const totalTokens = positiveHistory.reduce((sum, row) => sum + row.tokens, 0);
  const usdEstimate = decimalToNumber(totalCost.dividedBy(positiveHistory.length));

  return {
    ...applyBandThenOverhead(usdEstimate, HISTORY_BAND_RATIO, runOverhead(opts)),
    estimatedTokens: Math.round(totalTokens / positiveHistory.length),
    basis: "history",
    isFirstRun: false,
  };
}
