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

import { Prisma } from "@/generated/prisma";
import { estimateRunOverheadCost } from "@/lib/usage/enforce";
import { computeRunEstimate } from "@/lib/usage/run-estimate";

// B7 regression: the positive-history branches of computeRunEstimate used to return
// the historical average with NO run overhead, so comparative repeat-run estimates
// under-counted reviewer + reconcile + rescan cost. The decision (Architecture § B7)
// is: band the historical BASE only, then add the overhead as a FLAT term to all
// three of usdLow / usdEstimate / usdHigh. These tests fail on the pre-fix code
// (overhead absent) and pass after.
const HISTORY_BAND_RATIO = 0.25;
const COMPARATIVE_OPTS = { comparative: true, prevOpenFindingCount: 20 };

function overheadFor(opts: { comparative: boolean; prevOpenFindingCount?: number }): number {
  return Number(estimateRunOverheadCost(opts).toString());
}

describe("computeRunEstimate — history-branch run overhead (B7)", () => {
  beforeEach(() => {
    mockAuditRunFindMany.mockReset();
    mockApiUsageGroupBy.mockReset();
  });

  it("history branch: overhead is added flat to low/estimate/high (comparative)", async () => {
    mockAuditRunFindMany.mockResolvedValue([{ id: "run-1" }]);
    mockApiUsageGroupBy.mockResolvedValue([
      {
        auditRunId: "run-1",
        _sum: {
          costUsd: new Prisma.Decimal("2"),
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: null,
          cacheCreationTokens: null,
        },
      },
    ]);

    const estimate = await computeRunEstimate("project-1", COMPARATIVE_OPTS);

    // base avg = $2; overhead = reviewer 0.50 + reconcile 0.25 + ceil(20/10)=2
    // rescan batches. Comparative overhead is strictly larger than reviewer-only.
    const overhead = overheadFor(COMPARATIVE_OPTS);
    expect(overhead).toBeGreaterThan(0.5);

    const base = 2;
    expect(estimate.basis).toBe("history");
    expect(estimate.usdEstimate).toBeCloseTo(base + overhead);
    expect(estimate.usdLow).toBeCloseTo(base * (1 - HISTORY_BAND_RATIO) + overhead);
    expect(estimate.usdHigh).toBeCloseTo(base * (1 + HISTORY_BAND_RATIO) + overhead);

    // The full overhead term survives in BOTH bounds (it is not banded away).
    expect(estimate.usdLow - base * (1 - HISTORY_BAND_RATIO)).toBeCloseTo(overhead);
    expect(estimate.usdHigh - base * (1 + HISTORY_BAND_RATIO)).toBeCloseTo(overhead);
  });

  it("history_tokens branch: overhead is added flat to low/estimate/high (comparative)", async () => {
    mockAuditRunFindMany.mockResolvedValue([{ id: "run-1" }]);
    // First groupBy (positive-cost) empty → falls through to token-notional branch.
    mockApiUsageGroupBy.mockResolvedValueOnce([]).mockResolvedValueOnce([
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

    const estimate = await computeRunEstimate("project-1", COMPARATIVE_OPTS);
    const overhead = overheadFor(COMPARATIVE_OPTS);

    expect(estimate.basis).toBe("history_tokens");
    // Recover the banded base from the symmetric bounds: high - low = base * 2 * ratio.
    const base = (estimate.usdHigh - estimate.usdLow) / (2 * HISTORY_BAND_RATIO);
    expect(base).toBeGreaterThan(0);
    expect(estimate.usdEstimate).toBeCloseTo(base + overhead);
    expect(estimate.usdLow).toBeCloseTo(base * (1 - HISTORY_BAND_RATIO) + overhead);
    expect(estimate.usdHigh).toBeCloseTo(base * (1 + HISTORY_BAND_RATIO) + overhead);
  });

  it("non-comparative history still adds the reviewer-budget overhead", async () => {
    mockAuditRunFindMany.mockResolvedValue([{ id: "run-1" }]);
    mockApiUsageGroupBy.mockResolvedValue([
      {
        auditRunId: "run-1",
        _sum: {
          costUsd: new Prisma.Decimal("2"),
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: null,
          cacheCreationTokens: null,
        },
      },
    ]);

    const estimate = await computeRunEstimate("project-1");

    // No opts → comparative defaults false → overhead = reviewer budget only ($0.50).
    expect(estimate.usdEstimate).toBeCloseTo(2 + 0.5);
    expect(estimate.usdLow).toBeCloseTo(2 * 0.75 + 0.5);
    expect(estimate.usdHigh).toBeCloseTo(2 * 1.25 + 0.5);
  });
});
