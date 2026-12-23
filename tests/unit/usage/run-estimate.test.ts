import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
  }),
}));

const mockAuditRunFindMany = vi.hoisted(() => vi.fn());
const mockApiUsageGroupBy = vi.hoisted(() => vi.fn());
const mockComputeOpenRouterCost = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findMany: (...args: unknown[]) => mockAuditRunFindMany(...args),
    },
    apiUsage: {
      groupBy: (...args: unknown[]) => mockApiUsageGroupBy(...args),
    },
  },
}));

vi.mock("@/lib/audit/openrouter-pricing", () => ({
  computeOpenRouterCost: (...args: unknown[]) => mockComputeOpenRouterCost(...args),
}));

import { Prisma } from "@/generated/prisma";
import {
  DEFAULT_AUDIT_DOMAIN_COUNT,
  estimateJobCost,
  estimateRunOverheadCost,
} from "@/lib/usage/enforce";
import { P90_TOKENS } from "@/lib/usage/pricing";
import { computeRunEstimate } from "@/lib/usage/run-estimate";

describe("computeRunEstimate", () => {
  beforeEach(() => {
    mockAuditRunFindMany.mockReset();
    mockApiUsageGroupBy.mockReset();
    mockComputeOpenRouterCost.mockReset();
    mockComputeOpenRouterCost.mockResolvedValue(new Prisma.Decimal("1.5"));
  });

  it("uses the model basis with a wide band for a first run", async () => {
    mockAuditRunFindMany.mockResolvedValue([]);

    const estimate = await computeRunEstimate("project-1");
    const modelCost = Number(
      estimateJobCost("AUDIT_FULL", { domainCount: DEFAULT_AUDIT_DOMAIN_COUNT })
        .plus(estimateRunOverheadCost({ comparative: false }))
        .toString()
    );

    expect(estimate).toEqual({
      usdEstimate: modelCost,
      usdLow: modelCost * 0.5,
      usdHigh: modelCost * 1.5,
      estimatedTokens:
        (P90_TOKENS.AUDIT_PER_DOMAIN.input + P90_TOKENS.AUDIT_PER_DOMAIN.output) *
        DEFAULT_AUDIT_DOMAIN_COUNT,
      basis: "model",
      isFirstRun: true,
    });
    expect(mockApiUsageGroupBy).not.toHaveBeenCalled();
  });

  it("uses positive historical actuals with a tight band for run 2+", async () => {
    mockAuditRunFindMany.mockResolvedValue([
      { id: "run-3" },
      { id: "run-2" },
      { id: "run-1" },
    ]);
    mockApiUsageGroupBy.mockResolvedValue([
      {
        auditRunId: "run-1",
        _sum: {
          costUsd: new Prisma.Decimal("1"),
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: null,
          cacheCreationTokens: null,
        },
      },
      {
        auditRunId: "run-2",
        _sum: {
          costUsd: new Prisma.Decimal("3"),
          inputTokens: 200,
          outputTokens: 100,
          cacheReadTokens: 10,
          cacheCreationTokens: 10,
        },
      },
      {
        auditRunId: "run-3",
        _sum: {
          costUsd: new Prisma.Decimal("2"),
          inputTokens: 300,
          outputTokens: 150,
          cacheReadTokens: null,
          cacheCreationTokens: null,
        },
      },
    ]);

    const estimate = await computeRunEstimate("project-1");

    // Historical avg base = $2; band is applied to the base only, then the run
    // overhead (reviewer budget $0.50, non-comparative) is added as a flat term to
    // all three figures: low = 2*0.75 + 0.5, est = 2 + 0.5, high = 2*1.25 + 0.5.
    expect(estimate).toEqual({
      usdEstimate: 2.5,
      usdLow: 2,
      usdHigh: 3,
      estimatedTokens: 307,
      basis: "history",
      isFirstRun: false,
    });
    expect(mockAuditRunFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { projectId: "project-1", status: "COMPLETED", deletedAt: null },
        take: 100,
      })
    );
    expect(mockApiUsageGroupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          projectId: "project-1",
          auditRunId: { in: ["run-3", "run-2", "run-1"] },
        }),
      })
    );
  });

  it("uses token-derived history for zero-cost Anthropic runs", async () => {
    mockAuditRunFindMany.mockResolvedValue([{ id: "run-1" }, { id: "run-0" }]);
    mockApiUsageGroupBy
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          auditRunId: "run-1",
          model: "claude-sonnet-4-6",
          _sum: {
            inputTokens: 1_000,
            outputTokens: 100,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          },
        },
      ]);

    const estimate = await computeRunEstimate("project-1");

    expect(estimate.basis).toBe("history_tokens");
    expect(estimate.isFirstRun).toBe(false);
    // Overhead ($0.50 reviewer budget, non-comparative) is a flat term added after
    // banding the base, so usdEstimate includes it and the band relations hold on
    // the base (usdEstimate - overhead), not on usdEstimate directly.
    const overhead = 0.5;
    const base = estimate.usdEstimate - overhead;
    expect(base).toBeGreaterThan(0);
    expect(estimate.usdLow).toBeCloseTo(base * 0.75 + overhead);
    expect(estimate.usdHigh).toBeCloseTo(base * 1.25 + overhead);
  });

  it("falls back to model basis for unknown-model token history", async () => {
    mockAuditRunFindMany.mockResolvedValue([{ id: "run-1" }, { id: "run-0" }]);
    mockApiUsageGroupBy
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          auditRunId: "run-1",
          model: "gpt-5.4",
          _sum: {
            inputTokens: 1_000,
            outputTokens: 100,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          },
        },
      ]);

    const estimate = await computeRunEstimate("project-1");

    expect(estimate.basis).toBe("model");
    expect(estimate.isFirstRun).toBe(false);
  });

  it("only averages the five newest positive-cost runs", async () => {
    mockAuditRunFindMany.mockResolvedValue([
      { id: "run-6" },
      { id: "run-5" },
      { id: "run-4" },
      { id: "run-3" },
      { id: "run-2" },
      { id: "run-1" },
    ]);
    mockApiUsageGroupBy.mockResolvedValue(
      [1, 2, 3, 4, 5, 100].map((cost, index) => ({
        auditRunId: `run-${6 - index}`,
        _sum: {
          costUsd: new Prisma.Decimal(cost),
          inputTokens: 10,
          outputTokens: 0,
          cacheReadTokens: null,
          cacheCreationTokens: null,
        },
      }))
    );

    const estimate = await computeRunEstimate("project-1");

    // Avg of the 5 newest positive runs (1..5) = $3 base; + flat $0.50 overhead.
    expect(estimate.usdEstimate).toBe(3.5);
    expect(estimate.usdLow).toBe(2.75);
    expect(estimate.usdHigh).toBe(4.25);
    expect(estimate.basis).toBe("history");
  });

  it("treats the first run of an OpenRouter model as model-based even on a project with other-engine history", async () => {
    mockAuditRunFindMany.mockResolvedValue([]);

    const estimate = await computeRunEstimate("project-1", {
      engine: "openrouter",
      model: "mimo/mimo-v2.5-pro",
    });

    expect(estimate.basis).toBe("model");
    expect(estimate.isFirstRun).toBe(true);
    expect(mockAuditRunFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          projectId: "project-1",
          status: "COMPLETED",
          deletedAt: null,
          engine: "openrouter",
          engineModel: "mimo/mimo-v2.5-pro",
        },
      })
    );
    expect(mockApiUsageGroupBy).not.toHaveBeenCalled();
  });
});
