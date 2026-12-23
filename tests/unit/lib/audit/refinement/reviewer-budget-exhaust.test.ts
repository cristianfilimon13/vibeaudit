import { beforeEach, describe, expect, it, vi } from "vitest";

const mockReviewFindingsBatch = vi.hoisted(() => vi.fn());
const mockReadReviewerCache = vi.hoisted(() => vi.fn());
const mockWriteReviewerCache = vi.hoisted(() => vi.fn());
const mockEstimateCost = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/refinement/reviewer/client", () => ({
  reviewFindingsBatch: (...args: unknown[]) => mockReviewFindingsBatch(...args),
}));

vi.mock("@/lib/audit/refinement/reviewer/cache", () => ({
  getReviewerCacheKey: vi.fn(
    ({ findingFingerprint, snippetHash }) => `${findingFingerprint}:${snippetHash}`
  ),
  readReviewerCache: (...args: unknown[]) => mockReadReviewerCache(...args),
  // Batch read via mget delegates to the per-key mock; locks granted to all.
  readReviewerCacheBatch: async (keys: string[]) => {
    const map = new Map<string, unknown>();
    for (const key of keys) map.set(key, await mockReadReviewerCache(key));
    return map;
  },
  acquireReviewerLocks: async (keys: string[]) => new Set(keys),
  releaseReviewerLocks: async () => undefined,
  writeReviewerCache: (...args: unknown[]) => mockWriteReviewerCache(...args),
}));

vi.mock("@/lib/usage/pricing", () => ({
  estimateCost: (...args: unknown[]) => mockEstimateCost(...args),
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5 }),
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: () => "claude-sonnet-4-6",
}));

vi.mock("@/lib/logger", () => ({
  log: { warn: (...args: unknown[]) => mockWarn(...args) },
}));

import { Prisma } from "@/generated/prisma";
import { reviewFindingsRule } from "@/lib/audit/refinement/rules/reviewer/review-findings";
import { ReviewerBudget } from "@/lib/audit/refinement/reviewer/budget";
import { buildContext, buildFinding } from "../../audit-refinement/test-helpers";

const approachingWarns = () =>
  mockWarn.mock.calls.filter(
    (c) => c[0] === "[RefinementReviewer] Budget approaching limit"
  );

describe("ReviewerBudget.isNearLimit", () => {
  it("returns true when spent / limit >= threshold", () => {
    const budget = new ReviewerBudget(0.5, 0.4); // 0.4 / 0.5 = 0.80
    expect(budget.isNearLimit(0.8)).toBe(true);
  });

  it("returns false below the threshold", () => {
    const budget = new ReviewerBudget(0.5, 0.39); // 0.78
    expect(budget.isNearLimit(0.8)).toBe(false);
  });

  it("treats a zero/negative limit as already at-limit", () => {
    expect(new ReviewerBudget(0, 0).isNearLimit()).toBe(true);
  });

  it("exposes the configured limit", () => {
    expect(new ReviewerBudget(0.5).limitUsd().equals(new Prisma.Decimal(0.5))).toBe(
      true
    );
  });
});

describe("reviewFindingsRule — budget exhaustion signaling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadReviewerCache.mockResolvedValue(null);
    mockWriteReviewerCache.mockResolvedValue(undefined);
    mockReviewFindingsBatch.mockResolvedValue({
      ok: true,
      viaCli: false,
      results: [],
      modelVersion: "claude-sonnet-4-6",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });
  });

  it("writes a reviewer_budget_exhausted diagnostic when the managed budget is exhausted", async () => {
    // Per-batch estimate (1.0) exceeds the budget (0.5) → first claim fails.
    mockEstimateCost.mockReturnValue(1);
    const ctx = buildContext({
      keySource: "managed",
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });

    const outcome = await reviewFindingsRule.run(ctx);

    expect(ctx.telemetry.status).toBe("PARTIAL_FAILED");
    expect(outcome.diagnostics).toContain("reviewer_budget_exhausted");
    expect(mockReviewFindingsBatch).not.toHaveBeenCalled();
    // The signal must also land on telemetry.summary — the durable surface that
    // persistRefinement writes to AuditRefinementRun.summary (outcomes are not
    // persisted, so the diagnostic alone would never reach the DB).
    expect(ctx.telemetry.summary).toMatchObject({
      reviewerBudgetExhausted: true,
      reviewerBudgetSkippedFindings: 1,
    });
  });

  it("emits exactly one 'approaching limit' warn per run once spend crosses 80%", async () => {
    // Start at 0.4 spent (80% of 0.5). Each batch claims a small 0.05 estimate,
    // so both batches stay near-limit but the warn must fire only once.
    mockEstimateCost.mockReturnValue(0.05);
    const findings = Array.from({ length: 11 }, (_, i) =>
      buildFinding({ id: `finding-${i + 1}`, severity: "HIGH", qualityStatus: null })
    );
    const ctx = buildContext({
      keySource: "managed",
      findings,
      telemetry: { ...buildContext().telemetry, reviewerCostUsd: "0.4" },
    });

    await reviewFindingsRule.run(ctx);

    expect(approachingWarns()).toHaveLength(1);
    expect(approachingWarns()[0][1]).toMatchObject({ auditRunId: "run-1" });
  });

  it("does not warn or diagnose when spend stays well under 80%", async () => {
    mockEstimateCost.mockReturnValue(0.01);
    const ctx = buildContext({
      keySource: "managed",
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });

    const outcome = await reviewFindingsRule.run(ctx);

    expect(approachingWarns()).toHaveLength(0);
    expect(outcome.diagnostics ?? []).not.toContain("reviewer_budget_exhausted");
  });

  it("does not gate a BYOK run on the platform reviewer budget (no diagnostic)", async () => {
    mockEstimateCost.mockReturnValue(1); // would exhaust a managed budget
    const ctx = buildContext({
      keySource: "byok",
      apiKey: "sk-test",
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });

    const outcome = await reviewFindingsRule.run(ctx);

    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(1);
    expect(outcome.diagnostics ?? []).not.toContain("reviewer_budget_exhausted");
    expect(approachingWarns()).toHaveLength(0);
  });
});
