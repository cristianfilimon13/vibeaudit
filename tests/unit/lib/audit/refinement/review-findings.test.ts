import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockReviewFindingsBatch = vi.hoisted(() => vi.fn());
const mockReadReviewerCache = vi.hoisted(() => vi.fn());
const mockWriteReviewerCache = vi.hoisted(() => vi.fn());
const mockEstimateCost = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/refinement/reviewer/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/refinement/reviewer/client")>()),
  reviewFindingsBatch: (...args: unknown[]) => mockReviewFindingsBatch(...args),
}));

vi.mock("@/lib/audit/refinement/reviewer/cache", () => ({
  getReviewerCacheKey: vi.fn(({ findingFingerprint, snippetHash }) =>
    `${findingFingerprint}:${snippetHash}`
  ),
  readReviewerCache: (...args: unknown[]) => mockReadReviewerCache(...args),
  // The rule batch-reads via mget. Delegate per key (in order) to the
  // existing per-key mock so each test's cached/uncached setup still applies; grant
  // every single-flight lock so all misses are reviewed (no concurrent contender).
  readReviewerCacheBatch: async (keys: string[]) => {
    const map = new Map<string, unknown>();
    for (const key of keys) map.set(key, await mockReadReviewerCache(key));
    return map;
  },
  acquireReviewerLocks: vi.fn(async (keys: string[]) => new Set(keys)),
  releaseReviewerLocks: async () => undefined,
  writeReviewerCache: (...args: unknown[]) => mockWriteReviewerCache(...args),
}));

vi.mock("@/lib/usage/pricing", () => ({
  estimateCost: (...args: unknown[]) => mockEstimateCost(...args),
  FALLBACK_MODEL: "claude-opus-4-20250514",
}));

// Edges of the real reviewer client, which the OpenRouter price cases and the
// visibility cases run.
const mockSendQualityPrompt = vi.hoisted(() => vi.fn());
const mockRecordUsage = vi.hoisted(() => vi.fn());
const mockRedisGet = vi.hoisted(() => vi.fn());
const mockRedisSet = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mockSendQualityPrompt(...args),
}));

vi.mock("@/lib/usage/record", () => ({
  recordUsage: (...args: unknown[]) => mockRecordUsage(...args),
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ get: mockRedisGet, set: mockRedisSet }),
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
  }),
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: () => "claude-sonnet-4-6",
}));

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: (...args: unknown[]) => mockWarn(...args),
  },
}));

import { AuditCanceledError } from "@/lib/audit/cancellation";
import { runPipeline } from "@/lib/audit/refinement/pipeline";
import { acquireReviewerLocks, getReviewerCacheKey } from "@/lib/audit/refinement/reviewer/cache";
import { ALL_RULES } from "@/lib/audit/refinement/rules/registry";
import { reviewFindingsRule } from "@/lib/audit/refinement/rules/reviewer/review-findings";
import { truncateForReviewer } from "@/lib/audit/refinement/rules/reviewer/snippet";
import { REDIS_TIMEOUT_MS } from "@/lib/with-timeout";
import { buildContext, buildFinding } from "../../audit-refinement/test-helpers";

const TRUNCATION_MARKER = "[... trimis trunchiat]";

describe("reviewFindingsRule batching", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadReviewerCache.mockResolvedValue(null);
    mockWriteReviewerCache.mockResolvedValue(undefined);
    mockEstimateCost.mockImplementation((_model: string, inputTokens: number, outputTokens: number) =>
      (inputTokens + outputTokens) / 100_000
    );
    mockReviewFindingsBatch.mockResolvedValue({
      ok: true,
      results: [
        {
          findingId: "finding-1",
          verdict: "VERIFIED",
          reason: "Supported",
          citation: "const leaked = true;",
          reviewedSeverity: "HIGH",
        },
      ],
      modelVersion: "claude-sonnet-4-6",
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });
  });

  it("maps results by findingId, ignores hallucinated ids, and leaves omitted findings untouched", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null }),
        buildFinding({ id: "finding-2", severity: "HIGH", qualityStatus: null }),
      ],
    });

    mockReviewFindingsBatch.mockResolvedValueOnce({
      ok: true,
      results: [
        {
          findingId: "finding-1",
          verdict: "VERIFIED",
          reason: "Supported",
          citation: "const leaked = true;",
          reviewedSeverity: "HIGH",
        },
        {
          findingId: "ghost-id",
          verdict: "VERIFIED",
          reason: "Ghost",
          citation: "const leaked = true;",
          reviewedSeverity: "HIGH",
        },
      ],
      modelVersion: "claude-sonnet-4-6",
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });

    await reviewFindingsRule.run(ctx);

    expect(ctx.findings[0]?.reviewerVerdict).toBe("VERIFIED");
    expect(ctx.findings[1]?.reviewerVerdict).toBeNull();
    expect(mockWriteReviewerCache).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      "[RefinementReviewer] ignoring reviewer result for unknown finding",
      { findingId: "ghost-id" }
    );
    expect(mockWarn).toHaveBeenCalledWith(
      "[RefinementReviewer] reviewer omitted finding from batch response",
      { findingId: "finding-2" }
    );
  });

  it.each([
    ["CONTRADICTED", null, true],
    ["VERIFIED", "WEAK_EVIDENCE", false],
  ] as const)("discards duplicated %s decisions before applying or caching any of them", async (
    verdict, qualityStatus, visibleInReport
  ) => {
    const finding = buildFinding({ qualityStatus, visibleInReport });
    const other = buildFinding({ id: "other", fingerprint: "fp-other" });
    const ctx = buildContext({ findings: [finding, other] });
    const answer = {
      findingId: finding.id, verdict, reason: "Cited", citation: finding.codeSnippet,
      reviewedSeverity: null,
    };
    mockReviewFindingsBatch.mockResolvedValueOnce({
      ok: true, inputTokens: 100, outputTokens: 50, modelVersion: "test",
      results: [
        answer,
        { ...answer, findingId: other.id },
        { ...answer, verdict: "UNCERTAIN", citation: null },
      ],
    });

    await reviewFindingsRule.run(ctx);

    expect(finding).toMatchObject({ qualityStatus, visibleInReport, reviewerVerdict: null });
    expect(other.reviewerVerdict).toBe(verdict);
    expect(mockWriteReviewerCache).toHaveBeenCalledTimes(1);
  });

  it("skips cached findings when building reviewer batches", async () => {
    const ctx = buildContext({
      findings: [
        buildFinding({
          id: "finding-1",
          severity: "HIGH",
          qualityStatus: null,
          fingerprint: "fp-1",
        }),
        buildFinding({
          id: "finding-2",
          severity: "HIGH",
          qualityStatus: null,
          fingerprint: "fp-2",
        }),
      ],
    });

    mockReadReviewerCache
      .mockResolvedValueOnce({
        verdict: "VERIFIED",
        reason: "Cached",
        citation: "const leaked = true;",
        reviewedSeverity: "HIGH",
        modelVersion: "claude-sonnet-4-6",
      })
      .mockResolvedValueOnce(null);

    await reviewFindingsRule.run(ctx);

    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(1);
    expect(mockReviewFindingsBatch.mock.calls[0][0]).toHaveLength(1);
    expect(mockReviewFindingsBatch.mock.calls[0][0][0]).toMatchObject({
      findingId: "finding-2",
    });
  });

  it("builds the cache key from the project, the stored fingerprint and the snippet", async () => {
    const ctx = buildContext({
      projectId: "project-7",
      findings: [
        buildFinding({
          id: "finding-1",
          severity: "HIGH",
          qualityStatus: null,
          fingerprint: "fp-1",
        }),
      ],
    });

    await reviewFindingsRule.run(ctx);

    expect(vi.mocked(getReviewerCacheKey).mock.calls).toEqual([
      [
        {
          projectId: "project-7",
          findingFingerprint: "fp-1",
          snippetHash: createHash("sha256").update("const leaked = true;").digest("hex"),
        },
      ],
    ]);
  });

  it("truncates snippets to 4000 chars before batching and hashing", async () => {
    const longSnippet = "a".repeat(4500);
    const ctx = buildContext({
      findings: [
        buildFinding({
          id: "finding-1",
          severity: "HIGH",
          qualityStatus: null,
          codeSnippet: longSnippet,
        }),
      ],
    });

    await reviewFindingsRule.run(ctx);

    const snippet = mockReviewFindingsBatch.mock.calls[0][0][0].snippet as string;
    expect(snippet).toHaveLength(4000);
    expect(snippet.endsWith(`\n${TRUNCATION_MARKER}`)).toBe(true);
  });

  it("uses prompt-size-based budget estimates per batch", async () => {
    const ctx = buildContext({
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });

    await reviewFindingsRule.run(ctx);

    const batchPrompt = JSON.stringify(
      {
        findings: [
          {
            findingId: "finding-1",
            title: "Finding title",
            severity: "HIGH",
            description: "Finding description",
            filePath: "src/app/api/foo.ts",
            lineNumber: 12,
            snippet: "const leaked = true;",
          },
        ],
      },
      null,
      2
    );

    expect(mockEstimateCost).toHaveBeenCalledWith(
      "claude-sonnet-4-6",
      Math.ceil(batchPrompt.length / 4),
      100
    );
  });

  it("continues after a failed batch and marks telemetry as PARTIAL_FAILED", async () => {
    const heartbeat = vi.fn().mockResolvedValue(undefined);
    const findings = Array.from({ length: 11 }, (_, index) =>
      buildFinding({
        id: `finding-${index + 1}`,
        severity: "HIGH",
        qualityStatus: null,
      })
    );
    const ctx = buildContext({ findings, heartbeat });

    mockReviewFindingsBatch
      .mockResolvedValueOnce({
        ok: false,
        results: [],
        modelVersion: "claude-sonnet-4-6",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      })
      .mockResolvedValueOnce({
        ok: true,
        results: [
          {
            findingId: "finding-11",
            verdict: "VERIFIED",
            reason: "Supported",
            citation: "const leaked = true;",
            reviewedSeverity: "HIGH",
          },
        ],
        modelVersion: "claude-sonnet-4-6",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      });

    await reviewFindingsRule.run(ctx);

    expect(ctx.telemetry.status).toBe("PARTIAL_FAILED");
    expect(ctx.telemetry.reviewerCallsFailed).toBe(1);
    expect(ctx.findings[10]?.reviewerVerdict).toBe("VERIFIED");
    expect(heartbeat).toHaveBeenCalledTimes(2);
  });

  it("does not inflate reviewerCostUsd when a batch fails (cost reconciles with api_usage)", async () => {
    const ctx = buildContext({
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });

    mockReviewFindingsBatch.mockResolvedValueOnce({
      ok: false,
      results: [],
      modelVersion: "claude-sonnet-4-6",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });

    await reviewFindingsRule.run(ctx);

    // A failed batch records no real spend (reviewFindingsBatch is the only
    // writer of api_usage). The telemetry cost must not pick up the pre-flight
    // estimate on top, or AuditRefinementRun.reviewerCostUsd drifts above the
    // ledger. Budget was still pre-claimed, so the call was attempted.
    expect(ctx.telemetry.status).toBe("PARTIAL_FAILED");
    expect(ctx.telemetry.reviewerCallsFailed).toBe(1);
    expect(ctx.telemetry.reviewerCostUsd).toBe("0");
  });
});

describe("reviewFindingsRule — cancel signal", () => {
  const okResponse = {
    ok: true,
    viaCli: false,
    results: [],
    modelVersion: "claude-sonnet-4-6",
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockReadReviewerCache.mockResolvedValue(null);
    mockWriteReviewerCache.mockResolvedValue(undefined);
    mockEstimateCost.mockReturnValue(0.0001);
    mockReviewFindingsBatch.mockResolvedValue(okResponse);
  });

  it("passes ctx.signal to the reviewer call", async () => {
    const controller = new AbortController();
    const ctx = buildContext({
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
      signal: controller.signal,
    });

    await reviewFindingsRule.run(ctx);

    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(1);
    expect(mockReviewFindingsBatch.mock.calls[0]?.[6]).toBe(controller.signal);
  });

  it("stops before the next batch once the run is canceled", async () => {
    const controller = new AbortController();
    const findings = Array.from({ length: 11 }, (_, index) =>
      buildFinding({ id: `finding-${index + 1}`, severity: "HIGH", qualityStatus: null })
    );
    const ctx = buildContext({ findings, signal: controller.signal });
    mockReviewFindingsBatch.mockImplementationOnce(async () => {
      controller.abort();
      return okResponse;
    });

    await expect(reviewFindingsRule.run(ctx)).rejects.toBeInstanceOf(AuditCanceledError);
    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(1);
  });
});

describe("reviewFindingsRule — cost attribution (CLI/BYOK zeroing)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadReviewerCache.mockResolvedValue(null);
    mockWriteReviewerCache.mockResolvedValue(undefined);
    mockEstimateCost.mockImplementation(
      (_model: string, inputTokens: number, outputTokens: number) =>
        (inputTokens + outputTokens) / 100_000
    );
  });

  const successfulBatch = (viaCli: boolean) => ({
    ok: true,
    viaCli,
    results: [
      {
        findingId: "finding-1",
        verdict: "VERIFIED",
        reason: "Supported",
        citation: "const leaked = true;",
        reviewedSeverity: "HIGH",
      },
    ],
    modelVersion: "claude-sonnet-4-6",
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  });

  it("managed run: accumulates real reviewer cost", async () => {
    const ctx = buildContext({
      keySource: "managed",
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });
    mockReviewFindingsBatch.mockResolvedValueOnce(successfulBatch(false));

    await reviewFindingsRule.run(ctx);

    // estimateCost(100, 50) = 150 / 100_000 = 0.0015
    expect(ctx.telemetry.reviewerCostUsd).toBe("0.0015");
  });

  it("CLI run (viaCli): keeps reviewerCostUsd at 0", async () => {
    const ctx = buildContext({
      keySource: "managed",
      engine: "claude_cli",
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });
    mockReviewFindingsBatch.mockResolvedValueOnce(successfulBatch(true));

    await reviewFindingsRule.run(ctx);

    expect(ctx.telemetry.reviewerCostUsd).toBe("0");
    // The key-config is still forwarded to the client.
    expect(mockReviewFindingsBatch.mock.calls[0][4]).toMatchObject({ keySource: "managed" });
  });

  it("BYOK API run: keeps reviewerCostUsd at 0 even though viaCli is false", async () => {
    const ctx = buildContext({
      keySource: "byok",
      apiKey: "sk-test",
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });
    mockReviewFindingsBatch.mockResolvedValueOnce(successfulBatch(false));

    await reviewFindingsRule.run(ctx);

    expect(ctx.telemetry.reviewerCostUsd).toBe("0");
    expect(mockReviewFindingsBatch.mock.calls[0][4]).toMatchObject({
      keySource: "byok",
      apiKey: "sk-test",
    });
  });

  it("does NOT apply the platform reviewer budget to a BYOK run (MED-2)", async () => {
    // Per-batch estimate (1.0) exceeds the budget (0.5). A managed run would stop
    // (PARTIAL_FAILED, no call); a BYOK run costs the platform $0, so the cap must
    // not gate it.
    mockEstimateCost.mockReturnValue(1);
    const ctx = buildContext({
      keySource: "byok",
      apiKey: "sk-test",
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });
    mockReviewFindingsBatch.mockResolvedValueOnce(successfulBatch(false));

    await reviewFindingsRule.run(ctx);

    expect(mockReviewFindingsBatch).toHaveBeenCalledTimes(1);
    expect(ctx.findings[0]?.reviewerVerdict).toBe("VERIFIED");
    expect(ctx.telemetry.status).not.toBe("PARTIAL_FAILED");
  });

  it("still caps a MANAGED run that exceeds the reviewer budget (PARTIAL_FAILED, no call)", async () => {
    mockEstimateCost.mockReturnValue(1);
    const ctx = buildContext({
      keySource: "managed",
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });

    await reviewFindingsRule.run(ctx);

    expect(mockReviewFindingsBatch).not.toHaveBeenCalled();
    expect(ctx.telemetry.status).toBe("PARTIAL_FAILED");
  });

  it("BYOK key unavailable (byok, no apiKey): skips the reviewer entirely, marks PARTIAL_FAILED", async () => {
    const ctx = buildContext({
      keySource: "byok",
      apiKey: undefined,
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });

    await reviewFindingsRule.run(ctx);

    // No quality call → no managed credit burned, no cost added.
    expect(mockReviewFindingsBatch).not.toHaveBeenCalled();
    expect(ctx.telemetry.reviewerCostUsd).toBe("0");
    expect(ctx.telemetry.status).toBe("PARTIAL_FAILED");
    // Raw fallback: the finding is left unrefined.
    expect(ctx.findings[0]?.reviewerVerdict).toBeNull();
  });
});

describe("reviewFindingsRule — when a verdict hides a finding", () => {
  const SNIPPET = "const leaked = true;";
  const truncated = truncateForReviewer("x".repeat(4500));
  const weak = { qualityStatus: "WEAK_EVIDENCE", visibleInReport: false } as const;

  type Answer = { verdict: string; citation: string | null; reviewedSeverity?: string };

  beforeEach(async () => {
    vi.clearAllMocks();
    mockReadReviewerCache.mockResolvedValue(null);
    mockWriteReviewerCache.mockResolvedValue(undefined);
    mockEstimateCost.mockReturnValue(0.0001);
    // The real reviewer client runs, so the citation check is part of each case.
    const actual = await vi.importActual<typeof import("@/lib/audit/refinement/reviewer/client")>(
      "@/lib/audit/refinement/reviewer/client"
    );
    mockReviewFindingsBatch.mockImplementation(actual.reviewFindingsBatch);
  });

  /** Runs the rule on findings whose reviewer answers are given in the same order. */
  async function review(
    cases: Array<{ answer: Answer; finding?: Parameters<typeof buildFinding>[0] }>
  ) {
    const ctx = buildContext({
      findings: cases.map(({ finding }, index) =>
        buildFinding({
          id: `finding-${index + 1}`,
          severity: "HIGH",
          qualityStatus: null,
          codeSnippet: SNIPPET,
          fingerprint: `fp-${index + 1}`,
          ...finding,
        })
      ),
    });
    mockSendQualityPrompt.mockResolvedValueOnce({
      response: {
        content: JSON.stringify({
          results: cases.map(({ answer }, index) => ({
            findingId: `finding-${index + 1}`,
            reason: "The reviewer's reason.",
            reviewedSeverity: null,
            ...answer,
          })),
        }),
        inputTokens: 100,
        outputTokens: 50,
        model: "claude-sonnet-4-6",
      },
      viaCli: false,
    });

    await reviewFindingsRule.run(ctx);
    return ctx;
  }

  it.each([
    ["no citation", null],
    ["a citation that is not in the snippet", "const leaked = false;"],
  ])("keeps a HIGH finding visible on a contradiction with %s", async (_label, citation) => {
    const ctx = await review([
      { answer: { verdict: "CONTRADICTED", citation, reviewedSeverity: "INFO" } },
    ]);

    expect(ctx.findings[0]).toMatchObject({
      visibleInReport: true,
      qualityStatus: null,
      reviewerVerdict: "UNCERTAIN",
      reviewerReason: "The reviewer's reason.",
    });
    await expectHighGradeImpact(ctx);
    expect(mockWriteReviewerCache).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ verdict: "UNCERTAIN", reviewedSeverity: null })
    );
  });

  async function expectHighGradeImpact(ctx: ReturnType<typeof buildContext>) {
    await runPipeline(
      ALL_RULES.filter((rule) => rule.phase === "visibility" || rule.phase === "scoring"),
      ctx
    );
    expect(ctx.results[0]).toMatchObject({
      refinedSeverityCounts: { HIGH: 1, INFO: 0 },
      gradeRefined: "D",
    });
    expect(ctx.findings[0]).toMatchObject({
      visibleInReport: true,
      reviewerVerdict: "UNCERTAIN",
      reviewedSeverity: null,
    });
  }

  describe.each(["initial", "deferred"])("the %s cache read on a rerun", (read) => {
    it("distinguishes a literal final line at 4000 characters from a generated notice", async () => {
      const literal = ("\n" + TRUNCATION_MARKER).padStart(4000, "x");
      const ctx = buildContext({
        findings: [literal, "x".repeat(4500)].map((codeSnippet, index) =>
          buildFinding({ id: `f${index}`, fingerprint: "same", codeSnippet })
        ),
      });
      if (read === "deferred") {
        mockReadReviewerCache.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
        vi.mocked(acquireReviewerLocks).mockResolvedValueOnce(new Set());
      }
      mockReadReviewerCache.mockResolvedValue({
        verdict: "CONTRADICTED", citation: TRUNCATION_MARKER, reason: "Cached",
      });

      await reviewFindingsRule.run(ctx);

      expect(mockReviewFindingsBatch).not.toHaveBeenCalled();
      expect(ctx.findings.map((f) => f.reviewerVerdict)).toEqual(["CONTRADICTED", "UNCERTAIN"]);
      expect(mockReadReviewerCache.mock.calls[0][0]).not.toBe(mockReadReviewerCache.mock.calls[1][0]);
    });

    it.each([
      { verdict: "CONTRADICTED", citation: TRUNCATION_MARKER },
      { verdict: "UNCERTAIN", citation: null },
      { verdict: "VERIFIED", citation: "not in the source" },
      { verdict: "CONTRADICTED", citation: "actual code" },
    ])("rechecks a cached $verdict with citation $citation", async ({ verdict, citation }) => {
      const ctx = buildContext({
        findings: [buildFinding({
          severity: "HIGH",
          qualityStatus: null,
          codeSnippet: "actual code" + "x".repeat(4500),
          reviewerVerdict: "CONTRADICTED",
          reviewerCitation: TRUNCATION_MARKER,
          reviewedSeverity: "INFO",
        })],
      });
      if (read === "deferred") {
        mockReadReviewerCache.mockResolvedValueOnce(null);
        vi.mocked(acquireReviewerLocks).mockResolvedValueOnce(new Set());
      }
      mockReadReviewerCache.mockResolvedValueOnce({
        verdict, reason: "Old review", citation, reviewedSeverity: "INFO", modelVersion: "claude-sonnet-4-6",
      });

      const outcome = await reviewFindingsRule.run(ctx);

      expect(mockReadReviewerCache).toHaveBeenCalledTimes(read === "initial" ? 1 : 2);
      expect(outcome.findingsTouched).toBe(1);
      expect(mockReviewFindingsBatch).not.toHaveBeenCalled();
      if (citation === "actual code") {
        expect(ctx.findings[0]).toMatchObject({
          visibleInReport: false, reviewerVerdict: "CONTRADICTED", reviewedSeverity: "INFO",
        });
      } else {
        await expectHighGradeImpact(ctx);
      }
    });
  });

  it("rejects a contradiction citing only the truncation marker", async () => {
    const ctx = await review([
      {
        finding: { codeSnippet: "x".repeat(4500) },
        answer: { verdict: "CONTRADICTED", citation: TRUNCATION_MARKER },
      },
    ]);

    await expectHighGradeImpact(ctx);
  });

  it("accepts a citation on a literal final line at exactly 4000 characters", async () => {
    const ctx = await review([{
      finding: { codeSnippet: ("\n" + TRUNCATION_MARKER).padStart(4000, "x") },
      answer: { verdict: "CONTRADICTED", citation: TRUNCATION_MARKER },
    }]);
    expect(ctx.findings[0]).toMatchObject({ reviewerVerdict: "CONTRADICTED", visibleInReport: false });
  });

  it.each(["byok", "managed"] as const)(
    "counts changed decisions and honors supported verifications when %s review cannot run",
    async (keySource) => {
      mockEstimateCost.mockReturnValue(1);
      const verified = { ...weak, reviewerVerdict: "VERIFIED", reviewerCitation: SNIPPET } as const;
      const ctx = buildContext({
        keySource,
        findings: [
          buildFinding({ id: "supported", ...verified }),
          buildFinding({ id: "stale", ...verified, reviewerCitation: "old code" }),
          buildFinding({ id: "severity", reviewerVerdict: "UNCERTAIN", reviewedSeverity: "INFO" }),
          buildFinding({ id: "contradicted", reviewerVerdict: "CONTRADICTED", reviewerCitation: SNIPPET }),
          buildFinding({ id: "unchanged", reviewerVerdict: "UNCERTAIN" }),
          buildFinding({ id: "duplicate", ...verified, duplicateOfId: "supported" }),
        ],
      });

      const outcome = await reviewFindingsRule.run(ctx);

      expect(mockReviewFindingsBatch).not.toHaveBeenCalled();
      expect(ctx.telemetry.status).toBe("PARTIAL_FAILED");
      expect(outcome.findingsTouched).toBe(4);
      expect(ctx.findings[0]).toMatchObject({ qualityStatus: "VERIFIED", visibleInReport: true });
      expect(ctx.findings[1]).toMatchObject({ ...weak, reviewerVerdict: "UNCERTAIN" });
      expect(ctx.findings[2].reviewedSeverity).toBeNull();
      expect(ctx.findings[3]).toMatchObject({ qualityStatus: "CONTRADICTED", visibleInReport: false });
      expect(ctx.findings[5]).toMatchObject(weak);
    }
  );

  it("replaces a supported verification with a cached uncertain verdict on a weak MEDIUM", async () => {
    const ctx = buildContext({ findings: [buildFinding({
      ...weak, severity: "MEDIUM", reviewerVerdict: "VERIFIED", reviewerCitation: SNIPPET,
    })] });
    mockReadReviewerCache.mockResolvedValueOnce({ verdict: "UNCERTAIN", citation: null });

    const outcome = await reviewFindingsRule.run(ctx);

    expect(mockReviewFindingsBatch).not.toHaveBeenCalled();
    expect(outcome.findingsTouched).toBe(1);
    expect(ctx.findings[0]).toMatchObject({ ...weak, reviewerVerdict: "UNCERTAIN" });
  });

  it.each<{
    reason: string;
    finding?: Parameters<typeof buildFinding>[0];
    keySource?: "managed" | "byok";
    estimate?: number;
  }>([
    {
      reason: "missing evidence",
      finding: { codeSnippet: null, reviewerEvidenceSource: "skip_no_evidence" },
    },
    { reason: "a missing key", keySource: "byok" },
    { reason: "an exhausted budget", estimate: 1 },
    { reason: "a blank citation", keySource: "byok", finding: { reviewerCitation: "  \n " } },
    {
      reason: "a marker-only citation",
      keySource: "byok",
      finding: {
        codeSnippet: null,
        reviewerEvidence: truncated.snippet,
        reviewerEvidenceSourceLength: truncated.sourceLength,
        reviewerEvidenceSource: "file_backfill",
        reviewerCitation: TRUNCATION_MARKER,
      },
    },
  ])("rescores a reopened contradiction without a new call given $reason", async (test) => {
    if (test.estimate) mockEstimateCost.mockReturnValue(test.estimate);
    const ctx = buildContext({
      keySource: test.keySource ?? "managed",
      findings: [
        buildFinding({
          severity: "HIGH",
          reviewerVerdict: "CONTRADICTED",
          reviewedSeverity: "INFO",
          ...test.finding,
        }),
      ],
    });

    const outcome = await reviewFindingsRule.run(ctx);

    expect(mockReviewFindingsBatch).not.toHaveBeenCalled();
    expect(outcome.findingsTouched).toBe(1);
    await expectHighGradeImpact(ctx);
  });

  it.each([
    { citation: null, expected: null },
    { citation: "some other code", expected: null },
    { citation: SNIPPET, expected: "INFO" },
  ])("rechecks a stored UNCERTAIN severity before skipping review with citation $citation", async ({
    citation, expected,
  }) => {
    const ctx = buildContext({
      keySource: "byok",
      findings: [buildFinding({
        severity: "HIGH",
        codeSnippet: SNIPPET,
        qualityStatus: null,
        reviewerVerdict: "UNCERTAIN",
        reviewerCitation: citation,
        reviewedSeverity: "INFO",
      })],
    });
    await reviewFindingsRule.run(ctx);
    expect(mockReviewFindingsBatch).not.toHaveBeenCalled();
    expect(ctx.findings[0].reviewedSeverity).toBe(expected);
    if (!expected) await expectHighGradeImpact(ctx);
  });

  it("hides a finding on a contradiction whose citation is in the snippet", async () => {
    const ctx = await review([{ answer: { verdict: "CONTRADICTED", citation: SNIPPET } }]);

    expect(ctx.findings[0]).toMatchObject({
      visibleInReport: false,
      qualityStatus: "CONTRADICTED",
      reviewerVerdict: "CONTRADICTED",
      reviewerCitation: SNIPPET,
    });
  });

  it("keeps a HIGH finding visible when the reviewer is uncertain", async () => {
    const ctx = await review([{ answer: { verdict: "UNCERTAIN", citation: null } }]);

    expect(ctx.findings[0]).toMatchObject({
      visibleInReport: true,
      qualityStatus: null,
      reviewerVerdict: "UNCERTAIN",
    });
  });

  it.each([
    ["is uncertain", "UNCERTAIN"],
    ["contradicts it without a citation", "CONTRADICTED"],
  ])("leaves a weak finding hidden when the reviewer %s", async (_label, verdict) => {
    const ctx = await review([{ answer: { verdict, citation: null }, finding: weak }]);

    expect(ctx.findings[0]).toMatchObject({
      visibleInReport: false,
      qualityStatus: "WEAK_EVIDENCE",
      reviewerVerdict: "UNCERTAIN",
    });
  });

  it("shows a weak finding that the reviewer verifies with a citation", async () => {
    const ctx = await review([
      { answer: { verdict: "VERIFIED", citation: SNIPPET, reviewedSeverity: "MEDIUM" }, finding: weak },
    ]);

    expect(ctx.findings[0]).toMatchObject({
      visibleInReport: true,
      qualityStatus: "VERIFIED",
      reviewerVerdict: "VERIFIED",
      reviewedSeverity: "MEDIUM",
    });
  });

  it("keeps the same findings visible after the visibility phase", async () => {
    const ctx = await review([
      { answer: { verdict: "CONTRADICTED", citation: null } },
      { answer: { verdict: "UNCERTAIN", citation: null } },
      { answer: { verdict: "CONTRADICTED", citation: SNIPPET } },
      { answer: { verdict: "UNCERTAIN", citation: null }, finding: weak },
    ]);

    await runPipeline(
      ALL_RULES.filter((rule) => rule.phase === "visibility"),
      ctx
    );

    expect(ctx.findings.map((finding) => finding.visibleInReport)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});

describe("reviewFindingsRule — an OpenRouter batch on a model with no price", () => {
  const UNKNOWN_MODEL = "vendor/unknown-model";
  const fetchMock = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    mockReadReviewerCache.mockResolvedValue(null);
    mockWriteReviewerCache.mockResolvedValue(undefined);
    mockEstimateCost.mockImplementation(
      (_model: string, inputTokens: number, outputTokens: number) =>
        (inputTokens + outputTokens) / 100_000
    );
    // The real reviewer client runs; only its engine call and ledger write are stubbed.
    const actual = await vi.importActual<typeof import("@/lib/audit/refinement/reviewer/client")>(
      "@/lib/audit/refinement/reviewer/client"
    );
    mockReviewFindingsBatch.mockImplementation(actual.reviewFindingsBatch);
    mockSendQualityPrompt.mockResolvedValue({
      response: {
        content: JSON.stringify({
          results: [
            {
              findingId: "finding-1",
              verdict: "VERIFIED",
              reason: "Supported",
              citation: "const leaked = true;",
              reviewedSeverity: "HIGH",
            },
          ],
        }),
        tokensUsed: 150,
        inputTokens: 100,
        outputTokens: 50,
        model: UNKNOWN_MODEL,
        durationMs: 10,
      },
      viaCli: false,
    });
    mockRecordUsage.mockResolvedValue(undefined);
    // No cached price list, and the live /models list is down.
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue("OK");
    fetchMock.mockRejectedValue(new Error("network down"));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("uses the verdicts and records the batch at the conservative price, flagged", async () => {
    const ctx = buildContext({
      userId: "user-1",
      keySource: "managed",
      engine: "openrouter",
      model: UNKNOWN_MODEL,
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });

    await reviewFindingsRule.run(ctx);

    expect(mockSendQualityPrompt).toHaveBeenCalledTimes(1);
    expect(ctx.findings[0]?.reviewerVerdict).toBe("VERIFIED");
    expect(ctx.telemetry.reviewerCallsFailed).toBe(0);
    expect(ctx.telemetry.status).not.toBe("PARTIAL_FAILED");
    expect(mockRecordUsage).toHaveBeenCalledTimes(1);
    expect(mockRecordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "REFINEMENT_REVIEWER",
        model: UNKNOWN_MODEL,
        inputTokens: 100,
        outputTokens: 50,
        // The conservative price: estimateCost on FALLBACK_MODEL (stubbed above).
        costUsdOverride: 0.0015,
        metadata: { findingCount: 1, pricingFallback: true },
      })
    );
    expect(mockEstimateCost).toHaveBeenCalledWith("claude-opus-4-20250514", 100, 50);
  });

  it("a price cache that never answers still lets the batch reach the ledger", async () => {
    vi.useFakeTimers();
    mockRedisGet.mockReturnValue(new Promise(() => {}));
    mockRedisSet.mockReturnValue(new Promise(() => {}));
    const ctx = buildContext({
      userId: "user-1",
      keySource: "managed",
      engine: "openrouter",
      model: UNKNOWN_MODEL,
      findings: [buildFinding({ id: "finding-1", severity: "HIGH", qualityStatus: null })],
    });

    const done = reviewFindingsRule.run(ctx);
    await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS - 1);
    expect(mockRecordUsage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await done;

    expect(ctx.findings[0]?.reviewerVerdict).toBe("VERIFIED");
    expect(mockRecordUsage).toHaveBeenCalledTimes(1);
    expect(mockRecordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "REFINEMENT_REVIEWER",
        model: UNKNOWN_MODEL,
        costUsdOverride: 0.0015,
        metadata: { findingCount: 1, pricingFallback: true },
      })
    );
  });
});
