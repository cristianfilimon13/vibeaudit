import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real pricing module runs: only its edges are stubbed. Redis has no cached
// list and the live /models list is down, so an unknown model has no price.
const redisGet = vi.hoisted(() => vi.fn());
const redisSet = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());
const warnMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ get: redisGet, set: redisSet }),
}));

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: warnMock,
    error: vi.fn(),
    debug: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

import type { ClaudeResponse } from "@/lib/audit/claude-client";
import type { OpenRouterChatCompletionsClient } from "@/lib/audit/openrouter-loop";
import { sendOpenRouterCompletion, sendPromptViaOpenRouter } from "@/lib/audit/openrouter-client";
import { FALLBACK_MODEL, estimateCost } from "@/lib/usage/pricing";

const UNKNOWN_MODEL = "vendor/unknown-model";

function completion(content: string, finishReason = "stop") {
  return {
    model: UNKNOWN_MODEL,
    choices: [{ finish_reason: finishReason, message: { role: "assistant", content } }],
    usage: { prompt_tokens: 1000, completion_tokens: 100 },
  } as never;
}

const conservativeCost = Number(estimateCost(FALLBACK_MODEL, 1000, 100).toString());

describe("OpenRouter client: a paid answer on a model with no price", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchMock);
    redisGet.mockResolvedValue(null);
    redisSet.mockResolvedValue("OK");
    fetchMock.mockRejectedValue(new Error("network down"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sendOpenRouterCompletion returns the answer, priced at the conservative fallback", async () => {
    const create = vi
      .fn<OpenRouterChatCompletionsClient["create"]>()
      .mockResolvedValue(completion("quality json"));

    const response = await sendOpenRouterCompletion("system", "user", {
      model: UNKNOWN_MODEL,
      client: { create },
    });

    expect(response.content).toBe("quality json");
    expect(response.inputTokens).toBe(1000);
    expect(response.outputTokens).toBe(100);
    expect(response.costUsd).toBe(conservativeCost);
    expect(response.pricingFallback).toBe(true);
    expect(warnMock).toHaveBeenCalledWith(
      "OpenRouter call priced at the conservative fallback",
      expect.objectContaining({ model: UNKNOWN_MODEL })
    );
  });

  it("sendPromptViaOpenRouter returns the report, priced at the conservative fallback", async () => {
    const create = vi
      .fn<OpenRouterChatCompletionsClient["create"]>()
      .mockResolvedValue(completion("final report"));

    const response = await sendPromptViaOpenRouter("system", "user", ".", {
      model: UNKNOWN_MODEL,
      client: { create },
    });

    expect(response.content).toBe("final report");
    expect(response.costUsd).toBe(conservativeCost);
    expect(response.pricingFallback).toBe(true);
  });

  // The runner refuses an answer that the model did not end (ADR-47).
  it.each<[string, ClaudeResponse["completion"]]>([
    ["stop", { state: "complete" }],
    ["content_filter", { state: "interrupted", reason: "refusal" }],
  ])("sendPromptViaOpenRouter passes on how the answer ended (%s)", async (finishReason, expected) => {
    const create = vi
      .fn<OpenRouterChatCompletionsClient["create"]>()
      .mockResolvedValue(completion("final report", finishReason));

    const response = await sendPromptViaOpenRouter("system", "user", ".", {
      model: UNKNOWN_MODEL,
      client: { create },
    });

    expect(response.completion).toEqual(expected);
  });

  it("a priced model carries no fallback flag", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            id: UNKNOWN_MODEL,
            pricing: { prompt: "0.000001", completion: "0.000002" },
          },
        ],
      }),
    });
    const create = vi
      .fn<OpenRouterChatCompletionsClient["create"]>()
      .mockResolvedValue(completion("quality json"));

    const response = await sendOpenRouterCompletion("system", "user", {
      model: UNKNOWN_MODEL,
      client: { create },
    });

    expect(response.costUsd).toBe(0.0012);
    expect(response.pricingFallback).toBeUndefined();
  });
});
