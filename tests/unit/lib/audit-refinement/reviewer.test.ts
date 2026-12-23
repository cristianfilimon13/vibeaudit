import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSendPrompt = vi.hoisted(() => vi.fn());
const mockSendOpenRouter = vi.hoisted(() => vi.fn());
const mockComputeOpenRouterCost = vi.hoisted(() => vi.fn());
// The fallback flag the price after a call returns; a case sets it.
const priceFallback = vi.hoisted(() => ({ on: false }));
const mockRecordUsage = vi.hoisted(() => vi.fn());
const mockRedisGet = vi.hoisted(() => vi.fn());
const mockRedisSet = vi.hoisted(() => vi.fn());
const mockResolveBackend = vi.hoisted(() => vi.fn(async () => ({ engine: "claude_api" })));

vi.mock("@/lib/audit/claude-client", () => ({
  sendPrompt: (...args: unknown[]) => mockSendPrompt(...args),
}));

vi.mock("@/lib/audit/openrouter-client", () => ({
  sendOpenRouterCompletion: (...args: unknown[]) => mockSendOpenRouter(...args),
}));

vi.mock("@/lib/audit/openrouter-pricing", () => ({
  computeOpenRouterCost: (...args: unknown[]) => mockComputeOpenRouterCost(...args),
  // The price after a paid call, delegated to the compute stub.
  priceOpenRouterCall: async (model: string, input: number, output: number) => ({
    costUsd: Number(String(await mockComputeOpenRouterCost(model, input, output))),
    pricingFallback: priceFallback.on,
  }),
}));

// Quality-gate calls route through the configured engine; pin it to the API
// path so the mocked sendPrompt above is exercised (CLI engines are covered
// by the quality-llm unit test).
vi.mock("@/lib/audit/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/backend")>()),
  resolveAuditBackend: () => mockResolveBackend(),
}));

// The real routing runs; the spy records the options of each quality call.
vi.mock("@/lib/audit/quality-llm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit/quality-llm")>();
  return { ...actual, sendQualityPrompt: vi.fn(actual.sendQualityPrompt) };
});

vi.mock("@/lib/usage/record", () => ({
  recordUsage: (...args: unknown[]) => mockRecordUsage(...args),
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    get: (...args: unknown[]) => mockRedisGet(...args),
    set: (...args: unknown[]) => mockRedisSet(...args),
  }),
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_QUALITY_MODEL: "claude-sonnet-4-6",
  }),
}));

import { AuditCanceledError } from "@/lib/audit/cancellation";
import { sendQualityPrompt } from "@/lib/audit/quality-llm";
import { ReviewerBudget, selectFindingsForReviewer } from "@/lib/audit/refinement";
import {
  buildReviewerBatchSystemPrompt,
  buildReviewerSingleSystemPrompt,
  getReviewerCacheKey,
  readReviewerCache,
  type ReviewerPromptFinding,
  writeReviewerCache,
} from "@/lib/audit/refinement";
import { reviewFindingsBatch } from "@/lib/audit/refinement";
import { reviewFindingsRule } from "@/lib/audit/refinement/rules/reviewer/review-findings";
import { buildContext, buildFinding } from "./test-helpers";

const finding = buildFinding({
  fingerprint: "fp-1",
  title: "Health endpoint leaks build data",
  description: "The endpoint exposes internal metadata.",
  filePath: "src/app/api/health/route.ts",
  lineNumber: 12,
  codeSnippet: "return { buildId: process.env.BUILD_ID };",
  qualityStatus: "WEAK_EVIDENCE",
  visibleInReport: false,
});

const batchInput: ReviewerPromptFinding[] = [
  { findingId: finding.id, finding, snippet: finding.codeSnippet! },
];

describe("reviewer helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    priceFallback.on = false;
    mockComputeOpenRouterCost.mockResolvedValue({ toString: () => "0.125" });
  });

  it("downgrades a verified verdict when the citation is not present", async () => {
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({
        results: [
          {
            findingId: "finding-1",
            verdict: "VERIFIED",
            reason: "Confirmed in code.",
            citation: "missing substring",
            reviewedSeverity: "HIGH",
          },
        ],
      }),
      inputTokens: 100,
      outputTokens: 50,
      model: "claude-sonnet-4-6",
    });

    const response = await reviewFindingsBatch(
      batchInput,
      { userId: "user-1", projectId: "project-1", auditRunId: "run-1" },
      "/tmp/repo"
    );

    expect(response.results[0]).toMatchObject({ verdict: "UNCERTAIN", reviewedSeverity: null });
    expect(mockRecordUsage).toHaveBeenCalled();
    expect(mockSendPrompt.mock.calls[0]?.[0]).toBe(buildReviewerBatchSystemPrompt());
    expect(mockSendPrompt.mock.calls[0]?.[1]).not.toContain("projectContext");
  });

  it.each([
    ["is not in the snippet", "return { buildId: null };", "UNCERTAIN"],
    ["is missing", null, "UNCERTAIN"],
    [
      "is in the snippet with other whitespace",
      "return {  buildId:\n process.env.BUILD_ID };",
      "CONTRADICTED",
    ],
  ])("reads a contradicted verdict whose citation %s", async (_label, citation, verdict) => {
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({
        results: [
          {
            findingId: "finding-1",
            verdict: "CONTRADICTED",
            reason: "The code does not do this.",
            citation,
            reviewedSeverity: null,
          },
        ],
      }),
      inputTokens: 100,
      outputTokens: 50,
      model: "claude-sonnet-4-6",
    });

    const response = await reviewFindingsBatch(batchInput, undefined, "/tmp/repo");

    expect(response.ok).toBe(true);
    expect(response.results[0]).toMatchObject({
      findingId: "finding-1",
      verdict,
      reason: "The code does not do this.",
      citation,
    });
  });

  it("names its repository and gives the model no tools", async () => {
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({ results: [] }),
      inputTokens: 1,
      outputTokens: 1,
      model: "claude-sonnet-4-6",
    });

    await reviewFindingsBatch(batchInput, undefined, "/tmp/repo");

    expect(vi.mocked(sendQualityPrompt).mock.calls[0]?.[2]).toMatchObject({
      repoPath: "/tmp/repo",
      cliTools: [],
    });
  });

  it("keeps the batch-review prompt contract separate", async () => {
    expect(buildReviewerSingleSystemPrompt()).not.toContain('"results"');
    expect(buildReviewerBatchSystemPrompt()).toContain('"results"');
  });

  it("supports reviewer cache round trips", async () => {
    const key = getReviewerCacheKey({
      projectId: "project-1",
      findingFingerprint: "abc",
      snippetHash: "snippet-hash",
    });
    mockRedisGet.mockResolvedValue(
      JSON.stringify({
        verdict: "VERIFIED",
        reason: "Looks good",
        citation: "citation",
        reviewedSeverity: "HIGH",
        modelVersion: "claude-sonnet-4-6",
      })
    );

    const cached = await readReviewerCache(key);
    await writeReviewerCache(key, {
      verdict: "VERIFIED",
      reason: "Looks good",
      citation: "citation",
      reviewedSeverity: "HIGH",
      modelVersion: "claude-sonnet-4-6",
    });

    expect(cached?.verdict).toBe("VERIFIED");
    expect(mockRedisSet).toHaveBeenCalled();
  });

  it("enforces the reviewer budget cap", () => {
    const budget = new ReviewerBudget(0.5);
    expect(budget.claim(0.25)).toBe(true);
    expect(budget.claim(0.26)).toBe(false);
  });

  // The reviewer CLIENT must record $0 platform cost for BYOK
  // (and CLI), forward the BYOK key to the API path, and surface viaCli.
  describe("reviewFindingsBatch — BYOK/CLI cost attribution", () => {
    const okBatchResponse = {
      content: JSON.stringify({
        results: [
          {
            findingId: "finding-1",
            verdict: "VERIFIED",
            reason: "Confirmed.",
            citation: "return { buildId: process.env.BUILD_ID };",
            reviewedSeverity: "HIGH",
          },
        ],
      }),
      inputTokens: 100,
      outputTokens: 50,
      model: "claude-sonnet-4-6",
    };

    beforeEach(() => {
      mockSendPrompt.mockResolvedValue(okBatchResponse);
    });

    it("BYOK: forwards the key to sendPrompt and records costUsdOverride 0", async () => {
      const response = await reviewFindingsBatch(
        batchInput,
        { userId: "user-1", projectId: "project-1", auditRunId: "run-1" },
        "/tmp/repo",
        "claude_api",
        { keySource: "byok", apiKey: "sk-test" }
      );

      expect(response.ok).toBe(true);
      expect(response.viaCli).toBe(false);
      expect(mockSendPrompt.mock.calls[0]?.[2]).toMatchObject({
        keySource: "byok",
        apiKey: "sk-test",
      });
      expect(mockRecordUsage.mock.calls[0]?.[0]).toMatchObject({ costUsdOverride: 0 });
    });

    it("managed: records real cost (costUsdOverride undefined)", async () => {
      await reviewFindingsBatch(
        batchInput,
        { userId: "user-1", projectId: "project-1", auditRunId: "run-1" },
        "/tmp/repo",
        "claude_api",
        { keySource: "managed" }
      );

      expect(mockSendPrompt.mock.calls[0]?.[2]).toMatchObject({ keySource: "managed" });
      expect(mockRecordUsage.mock.calls[0]?.[0]).toMatchObject({ costUsdOverride: undefined });
    });

    it("openrouter managed: records OpenRouter cost with the actual returned model", async () => {
      mockSendOpenRouter.mockResolvedValue({
        content: okBatchResponse.content,
        inputTokens: 100,
        outputTokens: 50,
        model: "mimo/mimo-v2.5-pro:resolved",
      });

      await reviewFindingsBatch(
        batchInput,
        { userId: "user-1", projectId: "project-1", auditRunId: "run-1" },
        "/tmp/repo",
        "openrouter",
        { keySource: "managed" },
        "mimo/mimo-v2.5-pro"
      );

      expect(mockSendOpenRouter).toHaveBeenCalledTimes(1);
      expect(mockComputeOpenRouterCost).toHaveBeenCalledWith(
        "mimo/mimo-v2.5-pro:resolved",
        100,
        50
      );
      expect(mockRecordUsage.mock.calls[0]?.[0]).toMatchObject({
        costUsdOverride: 0.125,
        model: "mimo/mimo-v2.5-pro:resolved",
      });
    });

    it("flags an OpenRouter call priced at the conservative fallback", async () => {
      priceFallback.on = true;
      mockSendOpenRouter.mockResolvedValue({
        content: okBatchResponse.content,
        inputTokens: 100,
        outputTokens: 50,
        model: "vendor/unknown-model",
      });

      await reviewFindingsBatch(
        batchInput,
        { userId: "user-1", projectId: "project-1", auditRunId: "run-1" },
        "/tmp/repo",
        "openrouter",
        { keySource: "managed" },
        "vendor/unknown-model"
      );

      expect(mockRecordUsage.mock.calls[0]?.[0]).toMatchObject({
        kind: "REFINEMENT_REVIEWER",
        costUsdOverride: 0.125,
        metadata: { findingCount: 1, pricingFallback: true },
      });
    });

    it("returns viaCli:false in the error-fallback path too", async () => {
      mockSendPrompt.mockResolvedValue({ ...okBatchResponse, content: "{" });

      const response = await reviewFindingsBatch(batchInput, undefined, "/tmp/repo", "claude_api", {
        keySource: "byok",
        apiKey: "sk-test",
      });

      expect(response.ok).toBe(false);
      expect(response.viaCli).toBe(false);
    });
  });

  describe("cancel", () => {
    function abortingSend(controller: AbortController) {
      return async () => {
        controller.abort();
        throw new Error("Request was aborted.");
      };
    }

    it("reviewFindingsBatch throws AuditCanceledError, not ok:false, when the run is canceled", async () => {
      const controller = new AbortController();
      mockSendPrompt.mockImplementation(abortingSend(controller));

      await expect(
        reviewFindingsBatch(
          batchInput,
          undefined,
          "/tmp/repo",
          "claude_api",
          { keySource: "managed" },
          undefined,
          controller.signal
        )
      ).rejects.toBeInstanceOf(AuditCanceledError);
    });

    it("passes the signal to the quality call", async () => {
      const controller = new AbortController();
      mockSendPrompt.mockResolvedValue({
        content: JSON.stringify({ results: [] }),
        inputTokens: 1,
        outputTokens: 1,
        model: "claude-sonnet-4-6",
      });

      await reviewFindingsBatch(
        batchInput,
        undefined,
        "/tmp/repo",
        "claude_api",
        { keySource: "managed" },
        undefined,
        controller.signal
      );

      expect(mockSendPrompt.mock.calls[0]?.[2]).toMatchObject({ signal: controller.signal });
    });

    it("keeps ok:false for a plain error while the signal is live", async () => {
      const controller = new AbortController();
      mockSendPrompt.mockRejectedValue(new Error("upstream 500"));

      const response = await reviewFindingsBatch(
        batchInput,
        undefined,
        "/tmp/repo",
        "claude_api",
        { keySource: "managed" },
        undefined,
        controller.signal
      );

      expect(response.ok).toBe(false);
    });
  });

  // REGRESSION (selector): deterministic CONTRADICTED / REDACTED / DUPLICATE
  // / HIDDEN_FROM_REPORT findings must NOT be sent to the reviewer — that path
  // is the hallucination vector where the LLM "rehabilitates" them.
  it("selector excludes CONTRADICTED / REDACTED / DUPLICATE / HIDDEN_FROM_REPORT", () => {
    const findings = [
      buildFinding({ id: "f1", severity: "CRITICAL", qualityStatus: "CONTRADICTED" }),
      buildFinding({ id: "f2", severity: "HIGH", qualityStatus: "REDACTED" }),
      buildFinding({ id: "f3", severity: "HIGH", qualityStatus: "DUPLICATE" }),
      buildFinding({ id: "f4", severity: "CRITICAL", qualityStatus: "HIDDEN_FROM_REPORT" }),
      buildFinding({ id: "f5", severity: "HIGH", qualityStatus: "WEAK_EVIDENCE" }),
      buildFinding({ id: "f6", severity: "CRITICAL", qualityStatus: "VERIFIED" }),
      buildFinding({ id: "f7", severity: "LOW", qualityStatus: null }),
      buildFinding({ id: "f8", duplicateOfId: "f6", severity: "HIGH", qualityStatus: null }),
    ];

    const selected = selectFindingsForReviewer(findings);
    const ids = selected.map((f) => f.id).sort();

    expect(ids).toEqual(["f5", "f6"]);
  });

  // Option A+: a finding the evidence-backfill rule couldn't back
  // with real evidence must never reach the reviewer — sending it anyway means
  // verifying the claim against itself (title+description), the exact bug A+
  // removes. Absence claims get the same treatment: a verbatim citation can't
  // prove something doesn't exist.
  it("selector excludes findings marked skip_no_evidence or skip_absence_claim", () => {
    const findings = [
      buildFinding({
        id: "f1",
        severity: "CRITICAL",
        qualityStatus: null,
        reviewerEvidenceSource: "skip_no_evidence",
      }),
      buildFinding({
        id: "f2",
        severity: "CRITICAL",
        qualityStatus: null,
        reviewerEvidenceSource: "skip_absence_claim",
      }),
      buildFinding({
        id: "f3",
        severity: "CRITICAL",
        qualityStatus: null,
        reviewerEvidenceSource: "line_backfill",
      }),
    ];

    const selected = selectFindingsForReviewer(findings);
    const ids = selected.map((f) => f.id).sort();

    expect(ids).toEqual(["f3"]);
  });

  // REGRESSION (applyReviewerResult): even if a CONTRADICTED finding sneaks
  // through the selector (cached entry, future bug), the reviewer must not be
  // allowed to overwrite the deterministic verdict.
  it("review_findings rule never overwrites deterministic CONTRADICTED to VERIFIED", async () => {
    mockRedisGet.mockResolvedValue(null);
    mockSendPrompt.mockResolvedValue({
      content: JSON.stringify({
        verdict: "VERIFIED",
        reason: "Looks fine",
        citation: "snippet",
        reviewedSeverity: "LOW",
      }),
      inputTokens: 100,
      outputTokens: 50,
      model: "claude-sonnet-4-6",
    });

    const ctx = buildContext({
      findings: [
        // CONTRADICTED HIGH-severity — wouldn't normally reach the reviewer, but
        // we feed it directly via a forged candidate set to validate the guard.
        buildFinding({
          severity: "HIGH",
          qualityStatus: "CONTRADICTED",
          visibleInReport: false,
          codeSnippet: "snippet body",
        }),
      ],
    });

    await reviewFindingsRule.run(ctx);

    // Selector should have filtered it out → no reviewer call, no overwrite.
    expect(ctx.findings[0]?.qualityStatus).toBe("CONTRADICTED");
    expect(ctx.findings[0]?.visibleInReport).toBe(false);
    expect(mockSendPrompt).not.toHaveBeenCalled();
  });
});
