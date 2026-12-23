import { describe, it, expect, vi, beforeEach } from "vitest";
import type { sendQualityPrompt } from "@/lib/audit/quality-llm";
import { recordUsage } from "@/lib/usage/record";
import {
  matchSemantic,
  type SemanticFresh,
  type SemanticPrev,
} from "@/lib/audit/lineage/match-semantic";
import { readMatchCache } from "@/lib/audit/lineage/match-cache";

const sendQualityPromptMock = vi.hoisted(() => vi.fn<typeof sendQualityPrompt>());
vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: async (...args: Parameters<typeof sendQualityPrompt>) => {
    if (!args[2].repoPath) throw new Error("Quality call needs the repository path");
    return sendQualityPromptMock(...args);
  },
}));
vi.mock("@/lib/usage/record", () => ({
  recordUsage: vi.fn(),
}));
vi.mock("@/lib/audit/models", () => ({
  getQualityModel: () => "claude-sonnet-4-6",
}));
vi.mock("@/lib/audit/lineage/match-cache", () => ({
  getMatchCacheKey: () => "test-key",
  readMatchCache: vi.fn(async () => null),
  writeMatchCache: vi.fn(async () => {}),
}));

const recordUsageMock = vi.mocked(recordUsage);
const readMatchCacheMock = vi.mocked(readMatchCache);

const matchContext = { previousRunId: "prev-run", repoPath: "/repo" };

const fresh: SemanticFresh = {
  id: "f1",
  lineageKey: "key-f1",
  domain: "SECURITY",
  auditResultId: "result-1",
  filePath: "src/a.ts",
  title: "fresh",
  description: "desc",
};
const prev: SemanticPrev = {
  id: "p1",
  domain: "SECURITY",
  filePath: "src/a.ts",
  title: "prev",
  description: "desc",
};

beforeEach(() => {
  vi.clearAllMocks();
  readMatchCacheMock.mockResolvedValue(null);
  sendQualityPromptMock.mockResolvedValue({
    response: {
      content: JSON.stringify({ matchedId: "p1" }),
      inputTokens: 120,
      outputTokens: 20,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      model: "claude-sonnet-4-6",
      tokensUsed: 140,
      durationMs: 5,
    },
    viaCli: false,
  });
});

describe("matchSemantic — BYOK key threading (B14)", () => {
  it("forwards BYOK key + engine and records $0 platform cost", async () => {
    const result = await matchSemantic([fresh], [prev], {
      ...matchContext,
      budgetUsd: 1,
      engine: "claude_api",
      keyConfig: { keySource: "byok", apiKey: "sk-test" },
      usage: { userId: "u1", projectId: "p1", auditRunId: "r1" },
    });

    expect(result.matches).toEqual([{ freshId: "f1", previousId: "p1" }]);

    const [, , opts] = sendQualityPromptMock.mock.calls[0];
    expect(opts).toMatchObject({ keySource: "byok", apiKey: "sk-test", engine: "claude_api" });

    expect(recordUsageMock).toHaveBeenCalledTimes(1);
    expect(recordUsageMock.mock.calls[0][0]).toMatchObject({ costUsdOverride: 0 });
    // Aggregate cost reported must also be $0 for BYOK (reconciles with ledger).
    expect(result.costUsd).toBe("0");
  });

  it("does NOT apply the platform budget cap to a BYOK run (MED-2)", async () => {
    // Budget caps PLATFORM spend; a BYOK run costs the platform $0, so the cap
    // must not gate it. With budgetUsd:0 a managed run would drop everything;
    // BYOK must still run the match.
    const result = await matchSemantic([fresh], [prev], {
      ...matchContext,
      budgetUsd: 0,
      engine: "claude_api",
      keyConfig: { keySource: "byok", apiKey: "sk-test" },
      usage: { userId: "u1", projectId: "p1", auditRunId: "r1" },
    });

    expect(result.droppedDueToBudget).toBe(0);
    expect(result.matches).toEqual([{ freshId: "f1", previousId: "p1" }]);
    expect(sendQualityPromptMock).toHaveBeenCalledTimes(1);
  });

  it("still caps a MANAGED run at budgetUsd:0 (drops, no call)", async () => {
    const result = await matchSemantic([fresh], [prev], {
      ...matchContext,
      budgetUsd: 0,
      engine: "claude_api",
      keyConfig: { keySource: "managed" },
      usage: { userId: "u1", projectId: "p1", auditRunId: "r1" },
    });

    expect(result.droppedDueToBudget).toBe(1);
    expect(result.matches).toEqual([]);
    expect(sendQualityPromptMock).not.toHaveBeenCalled();
  });

  it("managed run records real cost", async () => {
    const result = await matchSemantic([fresh], [prev], {
      ...matchContext,
      budgetUsd: 1,
      engine: "claude_api",
      keyConfig: { keySource: "managed" },
      usage: { userId: "u1", projectId: "p1", auditRunId: "r1" },
    });

    const [, , opts] = sendQualityPromptMock.mock.calls[0];
    expect(opts).toMatchObject({ keySource: "managed" });
    expect(recordUsageMock.mock.calls[0][0]).toMatchObject({ costUsdOverride: undefined });
    expect(result.costUsd).not.toBe("0");
  });
});
