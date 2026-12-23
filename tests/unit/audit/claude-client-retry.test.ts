import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Anthropic from "@anthropic-ai/sdk";

const mockCreate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

vi.mock("@/lib/audit/models", () => ({
  getAuditModel: vi.fn(() => "claude-opus-4-8"),
}));

// getClient() reads ANTHROPIC_API_KEY via validateEnv(); stub it.
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ ANTHROPIC_API_KEY: "sk-test" }),
}));

vi.mock("@anthropic-ai/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/sdk")>();
  function MockAnthropic(this: { messages: { create: typeof mockCreate } }) {
    this.messages = { create: mockCreate };
  }
  Object.setPrototypeOf(MockAnthropic, actual.default);
  return { ...actual, default: MockAnthropic };
});

import { sendPrompt, computeRetryDelayMs } from "@/lib/audit/claude-client";
import { anthropicCircuitBreaker } from "@/lib/audit/circuit-breaker";

const OK_RESPONSE = {
  content: [{ type: "text", text: "ok" }],
  usage: { input_tokens: 1, output_tokens: 1 },
  model: "claude-opus-4-8",
};

function apiError(
  Ctor: new (
    status: number,
    error: unknown,
    message: string,
    headers: undefined
  ) => Anthropic.APIError,
  status: number
): Anthropic.APIError {
  return new Ctor(status, { type: "error" }, "boom", undefined);
}

describe("sendPrompt retry policy", () => {
  beforeEach(() => {
    mockCreate.mockReset();
    anthropicCircuitBreaker.reset();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries exactly once on a RateLimitError (maxAttempts=2)", async () => {
    mockCreate
      .mockRejectedValueOnce(apiError(Anthropic.RateLimitError, 429))
      .mockResolvedValueOnce(OK_RESPONSE);

    const promise = sendPrompt("sys", "user");
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await promise;

    expect(result.content).toBe("ok");
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it("does not retry a BadRequestError", async () => {
    const err = apiError(Anthropic.BadRequestError, 400);
    mockCreate.mockRejectedValue(err);

    await expect(sendPrompt("sys", "user")).rejects.toBe(err);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("maxAttempts=1 disables retries even for retryable errors", async () => {
    const err = apiError(Anthropic.RateLimitError, 429);
    mockCreate.mockRejectedValue(err);

    await expect(
      sendPrompt("sys", "user", { maxAttempts: 1 })
    ).rejects.toBe(err);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("surfaces the error after exhausting maxAttempts", async () => {
    const err = apiError(Anthropic.RateLimitError, 429);
    mockCreate.mockRejectedValue(err);

    const promise = sendPrompt("sys", "user", { maxAttempts: 2 });
    const assertion = expect(promise).rejects.toBe(err);
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it("an abort during the request stops the retry", async () => {
    const controller = new AbortController();
    const err = apiError(Anthropic.RateLimitError, 429);
    mockCreate.mockImplementationOnce(async () => {
      controller.abort(new Error("lock lost"));
      throw err;
    });

    await expect(
      sendPrompt("sys", "user", { signal: controller.signal })
    ).rejects.toBe(err);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("an abort during the backoff stops the retry", async () => {
    const controller = new AbortController();
    const reason = new Error("lock lost");
    mockCreate
      .mockRejectedValueOnce(apiError(Anthropic.RateLimitError, 429))
      .mockResolvedValueOnce(OK_RESPONSE);

    const assertion = expect(
      sendPrompt("sys", "user", { signal: controller.signal })
    ).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(500);
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(5_000);

    await assertion;
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });
});

describe("computeRetryDelayMs", () => {
  it("first retry waits at least the 1s base", () => {
    expect(computeRetryDelayMs(0)).toBeGreaterThanOrEqual(1_000);
  });

  it("delay increases with the retry index (exponential)", () => {
    // floor(retry 1) = 2000 > ceil(retry 0) = 1100
    expect(computeRetryDelayMs(1)).toBeGreaterThan(computeRetryDelayMs(0));
  });

  it("is capped", () => {
    expect(computeRetryDelayMs(50)).toBeLessThanOrEqual(30_000);
  });
});
