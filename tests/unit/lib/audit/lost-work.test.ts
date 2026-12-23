import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuditDomain } from "@/generated/prisma";

// A failed attempt that already paid for tokens leaves one lost-work row on the
// ledger. The ledger write and the OpenRouter price are mocked; the three error
// classes are the real ones the engines throw.

vi.mock("@/lib/logger", () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

const mockRecordUsage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/usage/record", () => ({
  recordUsage: (...args: unknown[]) => mockRecordUsage(...args),
}));

const mockPriceOpenRouterCall = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/openrouter-pricing", () => ({
  priceOpenRouterCall: (...args: unknown[]) => mockPriceOpenRouterCall(...args),
}));

import { recordLostWork, type LostWorkContext } from "@/lib/audit/lost-work";
import { SdkLoopError, type SdkLoopResult } from "@/lib/audit/sdk-loop";
import { OpenRouterLoopError, type OpenRouterLoopResult } from "@/lib/audit/openrouter-loop";
import { KeyInvalidError } from "@/lib/audit/anthropic-key";

const sdkPartial = (overrides: Partial<SdkLoopResult> = {}): SdkLoopResult => ({
  content: "",
  tokensUsed: 160,
  inputTokens: 120,
  outputTokens: 40,
  cacheReadInputTokens: 7,
  cacheCreationInputTokens: 3,
  model: "claude-sonnet-4-20250514",
  durationMs: 100,
  turnCount: 1,
  toolCalls: [],
  exhaustedMaxTurns: false,
  ...overrides,
});

const openRouterPartial = (
  overrides: Partial<OpenRouterLoopResult> = {}
): OpenRouterLoopResult => ({
  content: "",
  tokensUsed: 1_100,
  inputTokens: 1_000,
  outputTokens: 100,
  model: "xiaomi/mimo-v2.5-pro",
  durationMs: 100,
  turnCount: 1,
  toolCalls: [],
  exhaustedMaxTurns: false,
  ...overrides,
});

const context = (overrides: Partial<LostWorkContext> = {}): LostWorkContext => ({
  userId: "user-1",
  projectId: "project-1",
  auditRunId: "run-1",
  auditResultId: null,
  domain: AuditDomain.SECURITY,
  engine: "claude_sdk",
  model: null,
  keySource: "managed",
  retryAttempt: 1,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockRecordUsage.mockResolvedValue(undefined);
  mockPriceOpenRouterCall.mockResolvedValue({ costUsd: 0.0123, pricingFallback: false });
});

describe("recordLostWork", () => {
  it("records a failed SDK attempt once, at the engine's table price", async () => {
    await recordLostWork(
      new SdkLoopError("Claude SDK global timeout after 100ms", sdkPartial()),
      context({ retryAttempt: 2 })
    );

    expect(mockRecordUsage).toHaveBeenCalledExactlyOnceWith({
      userId: "user-1",
      projectId: "project-1",
      auditRunId: "run-1",
      model: "claude-sonnet-4-20250514",
      kind: "AUDIT",
      inputTokens: 120,
      outputTokens: 40,
      cacheReadTokens: 7,
      cacheCreationTokens: 3,
      metadata: {
        lostWork: true,
        trigger: "runner_retry",
        retryAttempt: 2,
        reason: "timeout",
        domain: "SECURITY",
      },
    });
    // No override: recordUsage prices the row from the Anthropic table.
    expect(mockRecordUsage.mock.calls[0][0].costUsdOverride).toBeUndefined();
    expect(mockPriceOpenRouterCall).not.toHaveBeenCalled();
  });

  it("records a failed SDK attempt on a BYOK key at zero cost", async () => {
    await recordLostWork(
      new SdkLoopError("fatal", sdkPartial()),
      context({ keySource: "byok" })
    );

    expect(mockRecordUsage).toHaveBeenCalledOnce();
    expect(mockRecordUsage.mock.calls[0][0].costUsdOverride).toBe(0);
  });

  it("records a failed OpenRouter attempt at the OpenRouter price", async () => {
    await recordLostWork(
      new OpenRouterLoopError("OpenRouter returned no choices", openRouterPartial()),
      context({ engine: "openrouter", model: "xiaomi/mimo-v2.5-pro" })
    );

    expect(mockPriceOpenRouterCall).toHaveBeenCalledExactlyOnceWith(
      "xiaomi/mimo-v2.5-pro",
      1_000,
      100
    );
    expect(mockRecordUsage).toHaveBeenCalledExactlyOnceWith({
      userId: "user-1",
      projectId: "project-1",
      auditRunId: "run-1",
      model: "xiaomi/mimo-v2.5-pro",
      kind: "AUDIT",
      inputTokens: 1_000,
      outputTokens: 100,
      costUsdOverride: 0.0123,
      metadata: {
        lostWork: true,
        trigger: "runner_retry",
        retryAttempt: 1,
        reason: "other",
        domain: "SECURITY",
      },
    });
  });

  it("flags a failed OpenRouter attempt priced at the conservative fallback", async () => {
    mockPriceOpenRouterCall.mockResolvedValueOnce({ costUsd: 0.0225, pricingFallback: true });

    await recordLostWork(
      new OpenRouterLoopError(
        "OpenRouter global timeout after 600000ms",
        openRouterPartial({ model: "vendor/unknown-model" })
      ),
      context({ engine: "openrouter", model: "vendor/unknown-model" })
    );

    expect(mockRecordUsage).toHaveBeenCalledOnce();
    const row = mockRecordUsage.mock.calls[0][0];
    expect(row.costUsdOverride).toBe(0.0225);
    expect(row.metadata).toEqual({
      lostWork: true,
      trigger: "runner_retry",
      retryAttempt: 1,
      reason: "timeout",
      domain: "SECURITY",
      pricingFallback: true,
    });
  });

  it("records the tokens a rejected BYOK key had already paid for, at zero cost", async () => {
    await recordLostWork(
      new KeyInvalidError(401, undefined, { partialResult: sdkPartial() }),
      context({ keySource: "byok" })
    );

    expect(mockRecordUsage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        model: "claude-sonnet-4-20250514",
        inputTokens: 120,
        outputTokens: 40,
        cacheReadTokens: 7,
        cacheCreationTokens: 3,
        costUsdOverride: 0,
        metadata: expect.objectContaining({ lostWork: true, trigger: "runner_retry" }),
      })
    );
    expect(mockPriceOpenRouterCall).not.toHaveBeenCalled();
  });

  it("puts the row on the result the attempt belongs to, when there is one", async () => {
    await recordLostWork(
      new SdkLoopError("fatal", sdkPartial()),
      context({ auditResultId: "result-1" })
    );

    expect(mockRecordUsage.mock.calls[0][0].auditResultId).toBe("result-1");
  });

  it("uses the run's model when the failed attempt names none", async () => {
    await recordLostWork(
      new OpenRouterLoopError("fatal", openRouterPartial({ model: "" })),
      context({ engine: "openrouter", model: "xiaomi/mimo-v2.5-pro" })
    );

    expect(mockPriceOpenRouterCall).toHaveBeenCalledWith("xiaomi/mimo-v2.5-pro", 1_000, 100);
    expect(mockRecordUsage.mock.calls[0][0].model).toBe("xiaomi/mimo-v2.5-pro");
  });

  it.each([
    ["a plain error", new Error("Claude CLI exited with code null")],
    ["an SDK error with no partial result", new SdkLoopError("fatal", null)],
    ["an OpenRouter error with no partial result", new OpenRouterLoopError("fatal", null)],
    ["a key rejection with no partial result", new KeyInvalidError(401)],
    ["a value that is not an error", "boom"],
  ])("records nothing for %s", async (_label, error) => {
    await recordLostWork(error, context());

    expect(mockRecordUsage).not.toHaveBeenCalled();
    expect(mockPriceOpenRouterCall).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an SDK attempt",
      new SdkLoopError(
        "aborted",
        sdkPartial({
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        })
      ),
    ],
    [
      "an OpenRouter attempt",
      new OpenRouterLoopError("aborted", openRouterPartial({ inputTokens: 0, outputTokens: 0 })),
    ],
    [
      "a key rejection",
      new KeyInvalidError(401, undefined, {
        partialResult: sdkPartial({
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        }),
      }),
    ],
  ])("records nothing for %s that used zero tokens", async (_label, error) => {
    await recordLostWork(error, context({ engine: "openrouter" }));

    expect(mockRecordUsage).not.toHaveBeenCalled();
    expect(mockPriceOpenRouterCall).not.toHaveBeenCalled();
  });

  it("records a partial result that has only cache tokens", async () => {
    await recordLostWork(
      new SdkLoopError(
        "fatal",
        sdkPartial({ inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 50, cacheCreationInputTokens: 0 })
      ),
      context()
    );

    expect(mockRecordUsage).toHaveBeenCalledOnce();
    expect(mockRecordUsage.mock.calls[0][0].cacheReadTokens).toBe(50);
  });
});
