import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockReviewFindingsBatch = vi.hoisted(() => vi.fn());
const mockEstimateCost = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/refinement/reviewer/client", () => ({
  reviewFindingsBatch: (...args: unknown[]) => mockReviewFindingsBatch(...args),
}));

// Every candidate is a cache miss and every single-flight lock is won, so each
// batch is one live reviewer call.
vi.mock("@/lib/audit/refinement/reviewer/cache", () => ({
  getReviewerCacheKey: vi.fn(
    ({ findingFingerprint, snippetHash }) => `${findingFingerprint}:${snippetHash}`
  ),
  readReviewerCacheBatch: async () => new Map(),
  acquireReviewerLocks: async (keys: string[]) => new Set(keys),
  releaseReviewerLocks: async () => undefined,
  writeReviewerCache: async () => undefined,
}));

vi.mock("@/lib/usage/pricing", () => ({
  estimateCost: (...args: unknown[]) => mockEstimateCost(...args),
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: () => "claude-sonnet-4-6",
}));

vi.mock("@/lib/logger", () => ({
  log: { warn: (...args: unknown[]) => mockWarn(...args) },
}));

import { reviewFindingsRule } from "@/lib/audit/refinement/rules/reviewer/review-findings";
import { buildContext, buildFinding } from "../../audit-refinement/test-helpers";

// The real validateEnv runs, so the cap and the budget are their defaults:
// 50 reviewer calls, $0.50.
const CAP_ENV = [
  "AUDIT_REFINEMENT_REVIEWER_MAX_CALLS",
  "AUDIT_REFINEMENT_REVIEWER_BUDGET_USD",
] as const;

// 600 HIGH findings with a snippet: every one is a reviewer candidate. The
// reviewer sends 10 per call, so 600 candidates need 60 calls.
const candidates = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    buildFinding({ id: `finding-${i}`, severity: "HIGH", qualityStatus: null })
  );

const capWarns = () =>
  mockWarn.mock.calls.filter(
    (c) => c[0] === "[RefinementReviewer] Call cap reached; skipping remaining findings"
  );

describe("reviewFindingsRule — call cap on every engine", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The defaults apply: the developer's own cap values must not change the counts.
    for (const name of CAP_ENV) vi.stubEnv(name, undefined);
    mockEstimateCost.mockReturnValue(0.001);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("stops a CLI refinement at 50 calls and marks it PARTIAL_FAILED with the cap diagnostic", async () => {
    mockReviewFindingsBatch.mockResolvedValue({
      ok: true,
      viaCli: true,
      results: [],
      modelVersion: "cli",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });
    const ctx = buildContext({ engine: "claude_cli", findings: candidates(600) });

    const outcome = await reviewFindingsRule.run(ctx);

    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(50);
    expect(ctx.telemetry.reviewerCallsCount).toBe(50);
    expect(ctx.telemetry.status).toBe("PARTIAL_FAILED");
    expect(outcome.diagnostics).toContain("reviewer_call_cap_reached");
    expect(outcome.diagnostics).not.toContain("reviewer_budget_exhausted");
    // The outcomes are not persisted; the summary is the durable surface.
    expect(ctx.telemetry.summary).toMatchObject({
      reviewerCallCapReached: true,
      reviewerCallCapSkippedFindings: 100,
    });
    expect(capWarns()).toHaveLength(1);
    expect(capWarns()[0][1]).toMatchObject({
      auditRunId: "run-1",
      maxCalls: 50,
      skippedFindingCount: 100,
    });
  });

  it("stops a BYOK refinement at 50 calls the same way", async () => {
    mockReviewFindingsBatch.mockResolvedValue({
      ok: true,
      viaCli: false,
      results: [],
      modelVersion: "claude-sonnet-4-6",
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });
    // A managed budget would stop this run after one call; BYOK never draws on it.
    mockEstimateCost.mockReturnValue(0.4);
    const ctx = buildContext({
      engine: "claude_api",
      keySource: "byok",
      apiKey: "sk-test",
      findings: candidates(600),
    });

    const outcome = await reviewFindingsRule.run(ctx);

    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(50);
    expect(ctx.telemetry.status).toBe("PARTIAL_FAILED");
    expect(outcome.diagnostics).toContain("reviewer_call_cap_reached");
    expect(outcome.diagnostics).not.toContain("reviewer_budget_exhausted");
    expect(ctx.telemetry.summary).toMatchObject({
      reviewerCallCapReached: true,
      reviewerCallCapSkippedFindings: 100,
    });
  });

  it("lets the USD budget stop an instance-key refinement first, as before", async () => {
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
    // $0.05 per batch against the $0.50 budget: 10 calls fit, the 11th does not.
    mockEstimateCost.mockReturnValue(0.05);
    const ctx = buildContext({
      engine: "claude_api",
      keySource: "managed",
      findings: candidates(600),
    });

    const outcome = await reviewFindingsRule.run(ctx);

    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(10);
    expect(ctx.telemetry.status).toBe("PARTIAL_FAILED");
    expect(outcome.diagnostics).toEqual(["reviewer_budget_exhausted"]);
    expect(ctx.telemetry.summary).toMatchObject({
      reviewerBudgetExhausted: true,
      reviewerBudgetSkippedFindings: 500,
    });
    expect(ctx.telemetry.summary).not.toHaveProperty("reviewerCallCapReached");
    expect(capWarns()).toHaveLength(0);
  });

  it("reads the cap from the environment", async () => {
    vi.stubEnv("AUDIT_REFINEMENT_REVIEWER_MAX_CALLS", "1");
    mockReviewFindingsBatch.mockResolvedValue({
      ok: true,
      viaCli: true,
      results: [],
      modelVersion: "cli",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });
    const ctx = buildContext({ engine: "claude_cli", findings: candidates(11) });

    const outcome = await reviewFindingsRule.run(ctx);

    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(1);
    expect(outcome.diagnostics).toContain("reviewer_call_cap_reached");
    expect(ctx.telemetry.summary).toMatchObject({ reviewerCallCapSkippedFindings: 1 });
  });

  it("adds no diagnostic when every batch fits under the cap", async () => {
    mockReviewFindingsBatch.mockResolvedValue({
      ok: true,
      viaCli: true,
      results: [],
      modelVersion: "cli",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });
    const ctx = buildContext({ engine: "claude_cli", findings: candidates(500) });

    const outcome = await reviewFindingsRule.run(ctx);

    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(50);
    expect(outcome.diagnostics ?? []).not.toContain("reviewer_call_cap_reached");
    expect(ctx.telemetry.status).not.toBe("PARTIAL_FAILED");
    expect(ctx.telemetry.summary).toBeNull();
  });
});
