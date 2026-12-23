import { beforeEach, describe, expect, it, vi } from "vitest";

const mockRunSdkToolLoop = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/sdk-loop", () => ({
  runSdkToolLoop: (...args: unknown[]) => mockRunSdkToolLoop(...args),
}));

vi.mock("@/lib/logger", () => ({
  log: {
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

import { sendPromptViaSdk } from "@/lib/audit/claude-sdk-client";
import { log } from "@/lib/logger";

describe("sendPromptViaSdk", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("passes BYOK options through and logs start/end telemetry", async () => {
    mockRunSdkToolLoop.mockResolvedValue({
      content: "ok",
      tokensUsed: 3,
      inputTokens: 1,
      outputTokens: 2,
      cacheReadInputTokens: 5,
      cacheCreationInputTokens: 0,
      model: "claude-sonnet-4-20250514",
      durationMs: 10,
      turnCount: 1,
      toolCalls: [],
      exhaustedMaxTurns: false,
    });

    await sendPromptViaSdk("system", "user", "/repo", {
      apiKey: "sk-test",
      keySource: "byok",
      maxTurns: 4,
    });

    expect(mockRunSdkToolLoop).toHaveBeenCalledWith("system", "user", {
      repoPath: "/repo",
      apiKey: "sk-test",
      keySource: "byok",
      maxTurns: 4,
    });
    expect(log.apiCall).toHaveBeenCalledWith(
      "Claude SDK",
      "tool-use loop started",
      expect.objectContaining({ keySource: "byok", maxTurns: 4 })
    );
    expect(log.apiCall).toHaveBeenCalledWith(
      "Claude SDK",
      "tool-use loop completed",
      expect.objectContaining({ turnCount: 1, inputTokens: 1 })
    );
  });

  it("logs API errors before rethrowing", async () => {
    const error = new Error("boom");
    mockRunSdkToolLoop.mockRejectedValue(error);

    await expect(sendPromptViaSdk("system", "user", "/repo")).rejects.toThrow(
      "boom"
    );
    expect(log.apiError).toHaveBeenCalledWith("Claude SDK", "tool-use loop", error);
  });
});
