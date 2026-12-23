import { beforeEach, describe, expect, it, vi } from "vitest";

const mockCreate = vi.hoisted(() => vi.fn());

// Preserve the real Anthropic error classes (classifyAnthropicError narrows via
// `instanceof`) while overriding the client so messages.create is controllable.
vi.mock("@anthropic-ai/sdk", async (importActual) => {
  const actual = await importActual<typeof import("@anthropic-ai/sdk")>();
  const MockAnthropic = vi.fn(function () {
    return { messages: { create: mockCreate } };
  });
  // Copy the static error classes (non-enumerable, so Object.assign misses them)
  // — classifyAnthropicError narrows via `instanceof Anthropic.<Error>` against
  // this same (mocked) default, so the classes must be the real constructors.
  for (const name of [
    "AuthenticationError",
    "PermissionDeniedError",
    "RateLimitError",
    "BadRequestError",
    "APIConnectionTimeoutError",
    "APIConnectionError",
    "APIError",
  ] as const) {
    (MockAnthropic as Record<string, unknown>)[name] = (
      actual.default as unknown as Record<string, unknown>
    )[name];
  }
  return { ...actual, default: MockAnthropic };
});

vi.mock("@/lib/logger", () => ({
  log: { warn: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));

import Anthropic from "@anthropic-ai/sdk";
import { runSdkToolLoop, SdkLoopError } from "@/lib/audit/sdk-loop";
import { KeyInvalidError } from "@/lib/audit/anthropic-key";

const originalEnv = process.env;

beforeEach(() => {
  vi.clearAllMocks();
  process.env = {
    ...originalEnv,
    DATABASE_URL: "postgresql://test@localhost/test",
    AUTH_SECRET: "secret",
  };
});

describe("runSdkToolLoop — BYOK auth → KeyInvalidError", () => {
  it("throws KeyInvalidError (not SdkLoopError) on a BYOK 401", async () => {
    mockCreate.mockRejectedValue(
      new Anthropic.AuthenticationError(401, { type: "error" }, "bad key", undefined)
    );

    await expect(
      runSdkToolLoop("system", "user", {
        repoPath: ".",
        keySource: "byok",
        apiKey: "sk-byok",
        maxTurns: 1,
      })
    ).rejects.toBeInstanceOf(KeyInvalidError);
  });

  it("carries the usage of the turns already paid on a KeyInvalidError", async () => {
    // Turn 1 is billed and asks for a tool; the key is revoked before turn 2.
    mockCreate
      .mockResolvedValueOnce({
        model: "claude-sonnet-4-20250514",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tool-1", name: "unknown_tool", input: {} }],
        usage: {
          input_tokens: 120,
          output_tokens: 40,
          cache_read_input_tokens: 7,
          cache_creation_input_tokens: 3,
        },
      })
      .mockRejectedValueOnce(
        new Anthropic.AuthenticationError(401, { type: "error" }, "revoked key", undefined)
      );

    const err = await runSdkToolLoop("system", "user", {
      repoPath: ".",
      keySource: "byok",
      apiKey: "sk-byok",
      model: "claude-sonnet-4-20250514",
      maxTurns: 5,
    }).catch((e: unknown) => e);

    // The error keeps its type, so the runner still invalidates the key.
    expect(err).toBeInstanceOf(KeyInvalidError);
    expect(err).not.toBeInstanceOf(SdkLoopError);
    const rejection = err as KeyInvalidError;
    expect(rejection.status).toBe(401);
    expect(rejection.partialResult).toMatchObject({
      inputTokens: 120,
      outputTokens: 40,
      cacheReadInputTokens: 7,
      cacheCreationInputTokens: 3,
      model: "claude-sonnet-4-20250514",
      turnCount: 1,
    });
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it("keeps a non-auth BYOK failure as a normalized SdkLoopError", async () => {
    mockCreate.mockRejectedValue(
      new Anthropic.BadRequestError(400, { type: "error" }, "bad input", undefined)
    );

    await expect(
      runSdkToolLoop("system", "user", {
        repoPath: ".",
        keySource: "byok",
        apiKey: "sk-byok",
        maxTurns: 1,
      })
    ).rejects.toBeInstanceOf(SdkLoopError);
  });

  it("does NOT throw KeyInvalidError for a managed-key auth failure", async () => {
    mockCreate.mockRejectedValue(
      new Anthropic.AuthenticationError(401, { type: "error" }, "bad key", undefined)
    );

    const err = await runSdkToolLoop("system", "user", {
      repoPath: ".",
      keySource: "managed",
      maxTurns: 1,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(SdkLoopError);
    expect(err).not.toBeInstanceOf(KeyInvalidError);
  });
});

describe("runSdkToolLoop — retry classification", () => {
  it("retries a 429 (RateLimitError → retryable) before giving up", async () => {
    // Two rate-limit failures then success — the loop must retry, not bail.
    mockCreate
      .mockRejectedValueOnce(
        new Anthropic.RateLimitError(429, { type: "error" }, "slow down", undefined)
      )
      .mockResolvedValueOnce({
        model: "claude-sonnet-4-20250514",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "recovered" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });

    const result = await runSdkToolLoop("system", "user", {
      repoPath: ".",
      maxTurns: 1,
    });

    expect(result.content).toBe("recovered");
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it("does NOT retry a 400 (BadRequestError → not retryable)", async () => {
    mockCreate.mockRejectedValue(
      new Anthropic.BadRequestError(400, { type: "error" }, "bad input", undefined)
    );

    await expect(
      runSdkToolLoop("system", "user", { repoPath: ".", maxTurns: 1 })
    ).rejects.toBeInstanceOf(SdkLoopError);

    // Single attempt, no retry — a non-retryable error breaks the loop immediately.
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("retries a generic 500 APIError (transient server error → retryable)", async () => {
    // A 500 is a transient server-side failure: the classifier marks it retryable,
    // matching the earlier inline check that a refactor had narrowed
    // away. One failure then a success → two attempts, recovered.
    mockCreate
      .mockRejectedValueOnce(
        new Anthropic.APIError(500, { type: "error" }, "server error", undefined)
      )
      .mockResolvedValueOnce({
        model: "claude-sonnet-4-20250514",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "recovered" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });

    const result = await runSdkToolLoop("system", "user", {
      repoPath: ".",
      maxTurns: 1,
    });

    expect(result.content).toBe("recovered");
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it("retries a 529 overloaded APIError", async () => {
    mockCreate
      .mockRejectedValueOnce(
        new Anthropic.APIError(529, { type: "error" }, "overloaded", undefined)
      )
      .mockResolvedValueOnce({
        model: "claude-sonnet-4-20250514",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });

    const result = await runSdkToolLoop("system", "user", {
      repoPath: ".",
      maxTurns: 1,
    });

    expect(result.content).toBe("ok");
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });
});

describe("runSdkToolLoop — abort signal", () => {
  it("bails before issuing a turn when the shared signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      runSdkToolLoop("system", "user", {
        repoPath: ".",
        signal: controller.signal,
        maxTurns: 5,
      })
    ).rejects.toBeInstanceOf(SdkLoopError);

    // The loop must not have started an LLM turn after the abort.
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
