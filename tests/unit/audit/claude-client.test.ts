import { describe, it, expect, vi, beforeEach } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import { KeyInvalidError } from "@/lib/audit/anthropic-key";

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

// getClient() reads ANTHROPIC_API_KEY via validateEnv(); stub it so the test
// doesn't require a full valid process.env.
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ ANTHROPIC_API_KEY: "sk-test" }),
}));

// Keep the real SDK (error classes intact for instanceof) but swap the
// constructor so every `new Anthropic()` yields a client whose
// `messages.create` is our spy.
vi.mock("@anthropic-ai/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/sdk")>();
  function MockAnthropic(this: { messages: { create: typeof mockCreate } }) {
    this.messages = { create: mockCreate };
  }
  // Inherit the SDK's static error classes (AuthenticationError, …) via the
  // prototype chain so `Anthropic.AuthenticationError` and the `instanceof`
  // checks in classifyAnthropicError still resolve to the real classes.
  Object.setPrototypeOf(MockAnthropic, actual.default);
  return { ...actual, default: MockAnthropic };
});

import { sendPrompt, type ClaudeResponse } from "@/lib/audit/claude-client";
import {
  anthropicCircuitBreaker,
  CircuitOpenError,
} from "@/lib/audit/circuit-breaker";

const OK_RESPONSE = {
  content: [{ type: "text", text: "hello" }],
  usage: { input_tokens: 10, output_tokens: 5 },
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

describe("sendPrompt", () => {
  beforeEach(() => {
    mockCreate.mockReset();
    anthropicCircuitBreaker.reset();
  });

  it("passes the SDK timeout option (no Promise.race)", async () => {
    mockCreate.mockResolvedValue(OK_RESPONSE);
    await sendPrompt("sys", "user", { timeoutMs: 1234 });
    expect(mockCreate).toHaveBeenCalledTimes(1);
    const [, requestOptions] = mockCreate.mock.calls[0];
    expect(requestOptions.timeout).toBe(1234);
  });

  it("forwards an AbortSignal to the SDK call", async () => {
    mockCreate.mockResolvedValue(OK_RESPONSE);
    const controller = new AbortController();
    await sendPrompt("sys", "user", { signal: controller.signal });
    const [, requestOptions] = mockCreate.mock.calls[0];
    expect(requestOptions.signal).toBe(controller.signal);
  });

  it("propagates an abort without an unhandled rejection", async () => {
    const abortErr = new DOMException("Aborted", "AbortError");
    mockCreate.mockRejectedValue(abortErr);
    await expect(
      sendPrompt("sys", "user", { signal: new AbortController().signal })
    ).rejects.toBe(abortErr);
  });

  it("throws KeyInvalidError on a BYOK 401", async () => {
    mockCreate.mockRejectedValue(apiError(Anthropic.AuthenticationError, 401));
    await expect(
      sendPrompt("sys", "user", { keySource: "byok" })
    ).rejects.toBeInstanceOf(KeyInvalidError);
  });

  it("returns a normalized message for a BYOK rate-limit (not KeyInvalid)", async () => {
    mockCreate.mockRejectedValue(apiError(Anthropic.RateLimitError, 429));
    await expect(
      sendPrompt("sys", "user", { keySource: "byok" })
    ).rejects.toThrow(/rate limit/i);
  });

  it("rethrows the raw error for a managed-key failure", async () => {
    const err = apiError(Anthropic.AuthenticationError, 401);
    mockCreate.mockRejectedValue(err);
    await expect(
      sendPrompt("sys", "user", { keySource: "managed" })
    ).rejects.toBe(err);
  });

  it("returns parsed content + token usage on success", async () => {
    mockCreate.mockResolvedValue(OK_RESPONSE);
    const result = await sendPrompt("sys", "user");
    expect(result.content).toBe("hello");
    expect(result.inputTokens).toBe(10);
    expect(result.outputTokens).toBe(5);
    expect(result.tokensUsed).toBe(15);
  });

  // The runner refuses an answer that the model did not end (ADR-47).
  it.each<[string | null | undefined, ClaudeResponse["completion"]]>([
    ["end_turn", { state: "complete" }],
    ["stop_sequence", { state: "complete" }],
    ["max_tokens", { state: "interrupted", reason: "token_limit" }],
    ["model_context_window_exceeded", { state: "interrupted", reason: "token_limit" }],
    ["refusal", { state: "interrupted", reason: "refusal" }],
    ["pause_turn", { state: "interrupted", reason: "not_final" }],
    ["tool_use", { state: "interrupted", reason: "not_final" }],
    ["a_new_reason", { state: "unknown" }],
    [null, { state: "unknown" }],
    [undefined, { state: "unknown" }],
  ])("reports how the answer ended for the stop reason %s", async (stopReason, completion) => {
    mockCreate.mockResolvedValue({ ...OK_RESPONSE, stop_reason: stopReason });

    expect(await sendPrompt("sys", "user")).toMatchObject({ content: "hello", completion });
  });

  it.each<[string, unknown[]]>([
    ["no content block", []],
    ["an empty text block", [{ type: "text", text: "" }]],
    ["a text block with only white space", [{ type: "text", text: " \n" }]],
    ["a first block with no text", [{ type: "thinking", thinking: "", signature: "" }]],
  ])("reports an empty answer for %s", async (_label, content) => {
    mockCreate.mockResolvedValue({ ...OK_RESPONSE, content, stop_reason: "end_turn" });

    const result = await sendPrompt("sys", "user");

    expect(result.content.trim()).toBe("");
    expect(result.completion).toEqual({ state: "interrupted", reason: "empty_answer" });
    // The call is paid: its usage must reach the ledger.
    expect(result).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  // The API sends a refusal before any output with no content block.
  it.each<[string, ClaudeResponse["completion"]]>([
    ["refusal", { state: "interrupted", reason: "refusal" }],
    ["max_tokens", { state: "interrupted", reason: "token_limit" }],
  ])("regression: an answer with no text keeps the interruption %s", async (stopReason, completion) => {
    mockCreate.mockResolvedValue({ ...OK_RESPONSE, content: [], stop_reason: stopReason });

    expect(await sendPrompt("sys", "user")).toMatchObject({ content: "", completion });
  });

  // The stop reason speaks for the whole message, so the whole text must follow it.
  it.each<[string, unknown[]]>([
    [
      "two text blocks",
      [
        { type: "text", text: "### H-01: First" },
        { type: "text", text: "### H-02: Second" },
      ],
    ],
    [
      "text blocks around a block of another type",
      [
        { type: "thinking", thinking: "private", signature: "" },
        { type: "text", text: "### H-01: First" },
        { type: "thinking", thinking: "private", signature: "" },
        { type: "text", text: "### H-02: Second" },
      ],
    ],
  ])("regression: keeps the whole text of an answer with %s", async (_label, content) => {
    mockCreate.mockResolvedValue({ ...OK_RESPONSE, content, stop_reason: "end_turn" });

    expect(await sendPrompt("sys", "user")).toMatchObject({
      content: "### H-01: First\n### H-02: Second",
      completion: { state: "complete" },
    });
  });

  it("fast-fails with CircuitOpenError without an HTTP call when the breaker is open", async () => {
    // Drive the shared breaker open via recorded retryable failures.
    for (let i = 0; i < 5; i++) anthropicCircuitBreaker.recordFailure(true);
    mockCreate.mockResolvedValue(OK_RESPONSE);

    await expect(sendPrompt("sys", "user")).rejects.toBeInstanceOf(
      CircuitOpenError
    );
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("BYOK calls bypass an open breaker (own key/quota, not the shared one)", async () => {
    for (let i = 0; i < 5; i++) anthropicCircuitBreaker.recordFailure(true);
    mockCreate.mockResolvedValue(OK_RESPONSE);

    const result = await sendPrompt("sys", "user", {
      keySource: "byok",
      apiKey: "sk-byok",
    });
    expect(result.content).toBe("hello");
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });
});
