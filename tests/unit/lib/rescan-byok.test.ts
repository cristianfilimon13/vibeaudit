import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const mockSendQualityPrompt = vi.hoisted(() => vi.fn());
const mockRecordUsage = vi.hoisted(() => vi.fn());
const mockComputeOpenRouterCost = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: (...args: unknown[]) => mockSendQualityPrompt(...args),
}));
vi.mock("@/lib/usage/record", () => ({
  recordUsage: (...args: unknown[]) => mockRecordUsage(...args),
}));
vi.mock("@/lib/audit/models", () => ({
  getQualityModel: () => "claude-sonnet-4-6",
}));
vi.mock("@/lib/audit/openrouter-pricing", () => ({
  computeOpenRouterCost: (...args: unknown[]) => mockComputeOpenRouterCost(...args),
  // The price after a paid call, delegated to the compute stub.
  priceOpenRouterCall: async (model: string, input: number, output: number) => ({
    costUsd: Number(String(await mockComputeOpenRouterCost(model, input, output))),
    pricingFallback: false,
  }),
}));

// validateEnv() throws in unit env (no DATABASE_URL/AUTH_SECRET); stub the budget
// read the rescan cap needs. BYOK/CLI calls below bypass the cap regardless.
vi.mock("@/lib/env", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/env")>()),
  validateEnv: () => ({ AUDIT_RECONCILE_RESCAN_BUDGET_USD: 0.5 }),
}));

import { rescanFindings, type FindingForRescan } from "@/lib/audit/rescan";

// Conceptual finding (filePath: null) keeps the test off the filesystem — no
// context is built, so only the quality call + usage recording are exercised.
const conceptualFinding: FindingForRescan = {
  id: "f1",
  title: "Hardcoded secret risk",
  description: "desc",
  filePath: null,
  lineNumber: null,
  codeSnippet: null,
  suggestion: null,
  severity: "HIGH",
  findingRef: "SEC-1",
};

const cannedResponse = {
  response: {
    content: JSON.stringify({
      results: [
        { findingId: "f1", verdict: "STILL_PRESENT", confidence: "LOW", reasoning: "x" },
      ],
    }),
    model: "claude-sonnet-4-6",
    inputTokens: 100,
    outputTokens: 20,
    durationMs: 5,
    tokensUsed: 120,
  },
  viaCli: false,
};

describe("rescanFindings — BYOK key threading", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQualityPrompt.mockResolvedValue(cannedResponse);
    mockRecordUsage.mockResolvedValue(undefined);
    mockComputeOpenRouterCost.mockReset();
  });

  it("forwards the BYOK key and records $0 platform cost", async () => {
    await rescanFindings([conceptualFinding], "/tmp/repo", {
      engine: "claude_api",
      keyConfig: { keySource: "byok", apiKey: "sk-test" },
      usage: { userId: "u1", projectId: "p1", auditRunId: "r1", trigger: "reconcile" },
    });

    const [, , opts] = mockSendQualityPrompt.mock.calls[0];
    expect(opts).toMatchObject({ keySource: "byok", apiKey: "sk-test" });

    expect(mockRecordUsage).toHaveBeenCalledTimes(1);
    expect(mockRecordUsage.mock.calls[0][0]).toMatchObject({ costUsdOverride: 0 });
  });

  it("managed run records real cost (override undefined)", async () => {
    await rescanFindings([conceptualFinding], "/tmp/repo", {
      engine: "claude_api",
      keyConfig: { keySource: "managed" },
      usage: { userId: "u1", projectId: "p1", auditRunId: "r1", trigger: "reconcile" },
    });

    const [, , opts] = mockSendQualityPrompt.mock.calls[0];
    expect(opts).toMatchObject({ keySource: "managed" });
    expect(mockRecordUsage.mock.calls[0][0]).toMatchObject({ costUsdOverride: undefined });
  });

  it("CLI run records $0 even without a BYOK key", async () => {
    mockSendQualityPrompt.mockResolvedValue({ ...cannedResponse, viaCli: true });

    await rescanFindings([conceptualFinding], "/tmp/repo", {
      engine: "claude_cli",
      usage: { userId: "u1", projectId: "p1", auditRunId: "r1", trigger: "reconcile" },
    });

    expect(mockRecordUsage.mock.calls[0][0]).toMatchObject({ costUsdOverride: 0 });
  });

  // An openrouter rescan (comparative reconcile / manual re-check) must
  // record cost via computeOpenRouterCost, never fall onto estimateCost → MODEL_PRICING
  // (which would mis-attribute the Opus fallback price), and must forward the run's
  // engineModel to the quality call.
  it("openrouter run records computeOpenRouterCost and forwards the model", async () => {
    const orResponse = {
      response: { ...cannedResponse.response, model: "mimo/mimo-v2.5-pro" },
      viaCli: false,
    };
    mockSendQualityPrompt.mockResolvedValue(orResponse);
    // A price no pricing table yields, so the row can only carry it from OpenRouter.
    mockComputeOpenRouterCost.mockResolvedValue({ toString: () => "0.0421" });

    await rescanFindings([conceptualFinding], "/tmp/repo", {
      engine: "openrouter",
      model: "mimo/mimo-v2.5-pro",
      keyConfig: { keySource: "managed" },
      usage: { userId: "u1", projectId: "p1", auditRunId: "r1", trigger: "reconcile" },
    });

    // Model threaded into the quality call (not the default curated model).
    const [, , opts] = mockSendQualityPrompt.mock.calls[0];
    expect(opts).toMatchObject({ engine: "openrouter", model: "mimo/mimo-v2.5-pro" });

    // Cost computed via the OpenRouter pricing path over the real tokens.
    expect(mockComputeOpenRouterCost).toHaveBeenCalledWith("mimo/mimo-v2.5-pro", 100, 20);

    // Recorded as the OpenRouter cost override — NOT undefined (estimateCost fallback).
    expect(mockRecordUsage.mock.calls[0][0]).toMatchObject({
      costUsdOverride: 0.0421,
    });
  });
});
