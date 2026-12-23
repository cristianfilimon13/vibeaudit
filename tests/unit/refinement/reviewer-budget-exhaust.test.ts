import { describe, it, expect, vi, beforeEach } from "vitest";

// When the managed reviewer budget runs dry mid-pipeline, the
// reviewer rule must (1) warn ONCE at the 80% threshold, (2) stop calling the
// LLM, (3) push a `reviewer_budget_exhausted` diagnostic into the rule outcome,
// (4) write the exhaustion signal to telemetry.summary, and (5) mark the
// refinement PARTIAL_FAILED — never silently truncate. These tests lock all five.

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

const mockValidateEnv = vi.hoisted(() => vi.fn());
vi.mock("@/lib/env", () => ({
  validateEnv: (...a: unknown[]) => mockValidateEnv(...a),
}));

const mockGetQualityModel = vi.hoisted(() => vi.fn(() => "claude-sonnet-4-6"));
vi.mock("@/lib/audit/models", () => ({
  getQualityModel: (...a: unknown[]) => mockGetQualityModel(...a),
}));

const mockIsCliEngine = vi.hoisted(() => vi.fn(() => false));
vi.mock("@/lib/audit/engine-helpers", () => ({
  isCliEngine: (...a: unknown[]) => mockIsCliEngine(...a),
}));

const mockEstimateCost = vi.hoisted(() => vi.fn());
vi.mock("@/lib/usage/pricing", () => ({
  estimateCost: (...a: unknown[]) => mockEstimateCost(...a),
}));

const mockReadReviewerCacheBatch = vi.hoisted(() => vi.fn());
const mockAcquireReviewerLocks = vi.hoisted(() => vi.fn());
const mockReleaseReviewerLocks = vi.hoisted(() => vi.fn());
const mockWriteReviewerCache = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/refinement/reviewer/cache", () => ({
  getReviewerCacheKey: (input: { findingFingerprint: string }) =>
    `key:${input.findingFingerprint}`,
  readReviewerCacheBatch: (...a: unknown[]) => mockReadReviewerCacheBatch(...a),
  acquireReviewerLocks: (...a: unknown[]) => mockAcquireReviewerLocks(...a),
  releaseReviewerLocks: (...a: unknown[]) => mockReleaseReviewerLocks(...a),
  writeReviewerCache: (...a: unknown[]) => mockWriteReviewerCache(...a),
}));

const mockReviewFindingsBatch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/refinement/reviewer/client", () => ({
  reviewFindingsBatch: (...a: unknown[]) => mockReviewFindingsBatch(...a),
}));

import { Prisma } from "@/generated/prisma";
import { log } from "@/lib/logger";
import { reviewFindingsRule } from "@/lib/audit/refinement/rules/reviewer/review-findings";
import type {
  RefinedFindingState,
  RuleContext,
} from "@/lib/audit/refinement/rules/types";

function makeFinding(i: number): RefinedFindingState {
  return {
    id: `find_${i}`,
    auditResultId: "res_1",
    // HIGH so selectFindingsForReviewer (real, not mocked) admits it.
    severity: "HIGH",
    reviewedSeverity: null,
    title: `Finding ${i}`,
    description: `Description ${i}`,
    filePath: `src/file${i}.ts`,
    lineNumber: i,
    codeSnippet: `const x${i} = ${i};`,
    suggestion: null,
    acceptedRiskId: null,
    sourceMetadata: null,
    qualityStatus: null,
    status: "OPEN",
    visibleInReport: true,
    qualityReasons: [],
    redactionApplied: false,
    fingerprint: `fp_${i}`,
    duplicateGroupKey: null,
    duplicateOfId: null,
    reviewerVerdict: null,
    reviewerReason: null,
    reviewerCitation: null,
  };
}

function makeCtx(
  findings: RefinedFindingState[],
  telemetryOverrides: Partial<RuleContext["telemetry"]> = {},
  ctxOverrides: Partial<RuleContext> = {}
): RuleContext {
  return {
    auditRunId: "run_1",
    projectId: "proj_1",
    userId: "user_1",
    repoPath: "/tmp/repo",
    engine: "claude_api",
    keySource: "managed",
    findings,
    results: [],
    telemetry: {
      status: "COMPLETED",
      findingsInput: findings.length,
      findingsVisible: 0,
      findingsHidden: 0,
      findingsRedacted: 0,
      findingsContradicted: 0,
      findingsWeakEvidence: 0,
      findingsAbsenceClaim: 0,
      findingsDuplicateCrossDomain: 0,
      reviewerCallsCount: 0,
      reviewerCallsFailed: 0,
      reviewerCostUsd: "0",
      summary: null,
      ...telemetryOverrides,
    },
    ...ctxOverrides,
  };
}

function warnCount(message: string): number {
  return (log.warn as ReturnType<typeof vi.fn>).mock.calls.filter(
    (c) => c[0] === message
  ).length;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockValidateEnv.mockReturnValue({
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 1.0,
  });
  mockGetQualityModel.mockReturnValue("claude-sonnet-4-6");
  mockIsCliEngine.mockReturnValue(false);
  // All cache misses; we win every lock.
  mockReadReviewerCacheBatch.mockResolvedValue(new Map());
  mockAcquireReviewerLocks.mockImplementation(async (keys: string[]) =>
    new Set(keys)
  );
  mockReleaseReviewerLocks.mockResolvedValue(undefined);
  mockWriteReviewerCache.mockResolvedValue(undefined);
  // Each batch returns clean VERIFIED verdicts for its findings.
  mockReviewFindingsBatch.mockImplementation(
    async (batch: Array<{ findingId: string }>) => ({
      ok: true,
      viaCli: false,
      results: batch.map((b) => ({
        findingId: b.findingId,
        verdict: "VERIFIED",
        reason: "looks real",
        citation: null,
        reviewedSeverity: null,
      })),
      modelVersion: "claude-sonnet-4-6",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    })
  );
});

describe("reviewer rule — budget exhaustion", () => {
  it("warns once at 80% then exhausts: diagnostic + telemetry + PARTIAL_FAILED", async () => {
    // Budget 1.0, pre-spent 0.8 (already at threshold), each batch costs 0.15.
    // 11 findings → two batches (10 + 1).
    //  batch 0: isNearLimit(0.8) → warn; claim(0.15) → 0.95 ok, LLM called.
    //  batch 1: isNearLimit(0.95) → no second warn; claim(0.15) → 1.1 > 1 → exhausted.
    mockEstimateCost.mockReturnValue(new Prisma.Decimal("0.15"));
    const findings = Array.from({ length: 11 }, (_, i) => makeFinding(i));
    const ctx = makeCtx(findings, { reviewerCostUsd: "0.8" });

    const outcome = await reviewFindingsRule.run(ctx);

    // (1) warn exactly once
    expect(warnCount("[RefinementReviewer] Budget approaching limit")).toBe(1);
    // (2) LLM called for the first batch only — the second batch was skipped
    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(1);
    // (3) diagnostic surfaced in the rule outcome
    expect(outcome.diagnostics).toContain("reviewer_budget_exhausted");
    // (4) durable signal on telemetry.summary
    expect(ctx.telemetry.summary).toMatchObject({
      reviewerBudgetExhausted: true,
      reviewerBudgetSkippedFindings: 1,
    });
    // (5) refinement marked PARTIAL_FAILED, not FAILED
    expect(ctx.telemetry.status).toBe("PARTIAL_FAILED");
    // exhaustion is logged too
    expect(warnCount("[RefinementReviewer] Budget exhausted; skipping remaining findings")).toBe(1);
  });

  it("does not warn or set a diagnostic when spend stays well under budget", async () => {
    mockEstimateCost.mockReturnValue(new Prisma.Decimal("0.01"));
    const findings = Array.from({ length: 3 }, (_, i) => makeFinding(i));
    const ctx = makeCtx(findings);

    const outcome = await reviewFindingsRule.run(ctx);

    expect(warnCount("[RefinementReviewer] Budget approaching limit")).toBe(0);
    expect(outcome.diagnostics).toBeUndefined();
    expect(ctx.telemetry.status).toBe("COMPLETED");
    expect(ctx.telemetry.summary).toBeNull();
    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(1);
  });

  it("emits the 80% warn exactly once even across multiple near-limit batches", async () => {
    // Pre-spend 0.8, tiny per-batch cost so several batches stay near-limit
    // without exhausting — proves the warn is gated to fire only once.
    mockEstimateCost.mockReturnValue(new Prisma.Decimal("0.02"));
    const findings = Array.from({ length: 25 }, (_, i) => makeFinding(i));
    const ctx = makeCtx(findings, { reviewerCostUsd: "0.8" });

    await reviewFindingsRule.run(ctx);

    // 3 batches (10+10+5), all near-limit, but only one warn.
    expect(warnCount("[RefinementReviewer] Budget approaching limit")).toBe(1);
    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(3);
  });
});

describe("reviewer rule — non-managed spend is not budget-gated", () => {
  it("skips the budget gate entirely for CLI engines (zero platform cost)", async () => {
    mockIsCliEngine.mockReturnValue(true);
    // Cost that WOULD exhaust a managed budget — must be ignored on the CLI path.
    mockEstimateCost.mockReturnValue(new Prisma.Decimal("5"));
    const findings = Array.from({ length: 11 }, (_, i) => makeFinding(i));
    const ctx = makeCtx(findings, { reviewerCostUsd: "0.9" }, { engine: "claude_cli" });

    const outcome = await reviewFindingsRule.run(ctx);

    expect(warnCount("[RefinementReviewer] Budget approaching limit")).toBe(0);
    expect(outcome.diagnostics).toBeUndefined();
    expect(ctx.telemetry.status).toBe("COMPLETED");
    // Both batches ran — no truncation.
    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(2);
  });

  it("skips the budget gate for BYOK runs (user pays their own bill)", async () => {
    mockEstimateCost.mockReturnValue(new Prisma.Decimal("5"));
    const findings = Array.from({ length: 11 }, (_, i) => makeFinding(i));
    const ctx = makeCtx(
      findings,
      { reviewerCostUsd: "0.9" },
      { keySource: "byok", apiKey: "sk-ant-user-key" }
    );

    const outcome = await reviewFindingsRule.run(ctx);

    expect(warnCount("[RefinementReviewer] Budget approaching limit")).toBe(0);
    expect(outcome.diagnostics).toBeUndefined();
    expect(ctx.telemetry.status).toBe("COMPLETED");
    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(2);
  });
});

describe("reviewer rule — BYOK key unavailable short-circuit", () => {
  it("skips the reviewer and downgrades to PARTIAL_FAILED without spending credit", async () => {
    const findings = Array.from({ length: 5 }, (_, i) => makeFinding(i));
    const ctx = makeCtx(findings, {}, { keySource: "byok", apiKey: undefined });

    const outcome = await reviewFindingsRule.run(ctx);

    expect(ctx.telemetry.status).toBe("PARTIAL_FAILED");
    expect(outcome.findingsTouched).toBe(0);
    expect(outcome.metadata).toMatchObject({ skipped: "byok_key_unavailable" });
    // No LLM call, no budget warn.
    expect(mockReviewFindingsBatch).not.toHaveBeenCalled();
    expect(warnCount("[RefinementReviewer] Budget approaching limit")).toBe(0);
  });
});
