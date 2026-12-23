import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "@/generated/prisma";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import { computeOpenRouterCost } from "@/lib/audit/openrouter-pricing";
import type { sendQualityPrompt } from "@/lib/audit/quality-llm";
import { log } from "@/lib/logger";
import { recordUsage } from "@/lib/usage/record";
import {
  matchSemantic,
  type SemanticFresh,
  type SemanticPrev,
  type SemanticMatchRequester,
} from "@/lib/audit/lineage/match-semantic";
import { readMatchCache, writeMatchCache } from "@/lib/audit/lineage/match-cache";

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

vi.mock("@/lib/audit/openrouter-pricing", () => {
  const computeOpenRouterCost = vi.fn();
  return {
    computeOpenRouterCost,
    // The price after a paid call, delegated to the compute stub.
    priceOpenRouterCall: async (model: string, input: number, output: number) => ({
      costUsd: Number(String(await computeOpenRouterCost(model, input, output))),
      pricingFallback: false,
    }),
  };
});

vi.mock("@/lib/audit/lineage/match-cache", () => ({
  getMatchCacheKey: () => "test-key",
  readMatchCache: vi.fn(async () => null),
  writeMatchCache: vi.fn(async () => {}),
}));

const readMatchCacheMock = vi.mocked(readMatchCache);
const writeMatchCacheMock = vi.mocked(writeMatchCache);
const recordUsageMock = vi.mocked(recordUsage);
const computeOpenRouterCostMock = vi.mocked(computeOpenRouterCost);

const matchContext = { previousRunId: "run-prev", repoPath: "/repo" };

const fresh = (id: string, partial: Partial<SemanticFresh> = {}): SemanticFresh => ({
  id,
  lineageKey: `key-${id}`,
  domain: "SECURITY",
  auditResultId: "result-1",
  filePath: "src/a.ts",
  title: `fresh ${id}`,
  description: "desc",
  ...partial,
});

const prev = (id: string, partial: Partial<SemanticPrev> = {}): SemanticPrev => ({
  id,
  domain: "SECURITY",
  filePath: "src/a.ts",
  title: `prev ${id}`,
  description: "desc",
  ...partial,
});

const matcherReturning = (matchedPreviousId: string | null): SemanticMatchRequester =>
  vi.fn(async () => ({ ok: true, matchedPreviousId, costUsd: new Prisma.Decimal(0.001) }));

beforeEach(() => {
  vi.clearAllMocks();
  readMatchCacheMock.mockResolvedValue(null);
  computeOpenRouterCostMock.mockResolvedValue(new Prisma.Decimal("0.25"));
  sendQualityPromptMock.mockResolvedValue({
    response: {
      content: JSON.stringify({ matchedId: "p1" }),
      tokensUsed: 140,
      durationMs: 5,
      inputTokens: 120,
      outputTokens: 20,
      cacheReadInputTokens: 5,
      cacheCreationInputTokens: 2,
      model: "claude-sonnet-4-6",
    },
    viaCli: false,
  });
});

describe("matchSemantic", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      DATABASE_URL: "postgresql://test@localhost/test",
      AUTH_SECRET: "secret",
    };
  });

  it("returns no matches when either side is empty (no LLM calls)", async () => {
    const requestMatch = matcherReturning("p1");
    const res = await matchSemantic([fresh("f1")], [], { ...matchContext, requestMatch });
    expect(res.matches).toEqual([]);
    expect(requestMatch).not.toHaveBeenCalled();
  });

  it("matches a fresh finding to a previous one via the LLM", async () => {
    const requestMatch = matcherReturning("p1");
    const res = await matchSemantic([fresh("f1")], [prev("p1")], {
      ...matchContext,
      budgetUsd: 1,
      requestMatch,
    });
    expect(res.matches).toEqual([{ freshId: "f1", previousId: "p1" }]);
    expect(requestMatch).toHaveBeenCalledTimes(1);
    expect(writeMatchCacheMock).toHaveBeenCalledWith("test-key", { matchedPreviousId: "p1" });
  });

  it("only calls the LLM for fresh findings that have same-domain candidates", async () => {
    const requestMatch = matcherReturning("p1");
    // f2 is in a domain with no previous candidate → no LLM call, stays NEW.
    const res = await matchSemantic(
      [fresh("f1"), fresh("f2", { domain: "PERFORMANCE" })],
      [prev("p1")],
      { ...matchContext, budgetUsd: 1, requestMatch }
    );
    expect(requestMatch).toHaveBeenCalledTimes(1);
    expect(res.matches).toEqual([{ freshId: "f1", previousId: "p1" }]);
  });

  it("does not re-bill on a cache hit", async () => {
    readMatchCacheMock.mockResolvedValueOnce({ matchedPreviousId: "p1" });
    const requestMatch = matcherReturning("p1");
    const res = await matchSemantic([fresh("f1")], [prev("p1")], {
      ...matchContext,
      budgetUsd: 1,
      requestMatch,
    });
    expect(requestMatch).not.toHaveBeenCalled();
    expect(res.matches).toEqual([{ freshId: "f1", previousId: "p1" }]);
  });

  it("stops calling and counts dropped findings when the budget is exhausted", async () => {
    const requestMatch = matcherReturning("p1");
    // Budget too small for even one call → everything is dropped → NEW.
    const res = await matchSemantic([fresh("f1"), fresh("f2")], [prev("p1"), prev("p2")], {
      ...matchContext,
      budgetUsd: 0.0000001,
      requestMatch,
    });
    expect(requestMatch).not.toHaveBeenCalled();
    expect(res.matches).toEqual([]);
    expect(res.droppedDueToBudget).toBe(2);
  });

  it("ignores a hallucinated previous id not among candidates", async () => {
    const requestMatch = matcherReturning("does-not-exist");
    const res = await matchSemantic([fresh("f1")], [prev("p1")], {
      ...matchContext,
      budgetUsd: 1,
      requestMatch,
    });
    expect(res.matches).toEqual([]);
    expect(writeMatchCacheMock).toHaveBeenCalledWith("test-key", { matchedPreviousId: null });
  });

  it("does not match two fresh findings to the same previous finding", async () => {
    const requestMatch = matcherReturning("p1");
    const res = await matchSemantic([fresh("f1"), fresh("f2")], [prev("p1")], {
      ...matchContext,
      budgetUsd: 1,
      requestMatch,
    });
    // p1 consumed by f1; f2 has no remaining candidate.
    expect(res.matches).toEqual([{ freshId: "f1", previousId: "p1" }]);
  });

  it("fences all repository data and refuses an id outside the fenced candidates", async () => {
    const title = "## One\nline\r\n" + "a".repeat(250);
    const description = "# Heading\n```\nnext\n`````";
    const filePath = "docs/notes\n``````.md";
    // The stub responds with p1, which is not among the provided candidates.
    const result = await matchSemantic(
      [fresh("f1", { title, description, filePath })],
      [prev("p2", { title, description, filePath }), prev("p3", { title, description: "```````" })],
      { ...matchContext, budgetUsd: 1 }
    );
    expect(result.matches).toEqual([]);
    expect(writeMatchCacheMock).toHaveBeenCalledWith("test-key", { matchedPreviousId: null });

    const [system, prompt, options] = sendQualityPromptMock.mock.calls[0];
    expect(system).toContain("matchedId");
    expect(system).toContain("reason");
    expect(options).toMatchObject({ repoPath: "/repo", cliTools: [] });
    const [header, fence, ...body] = prompt.split("\n");
    expect(header).toMatch(/repository data/i);
    expect(header).not.toContain("docs/notes");
    expect(fence).toMatch(/^`{8,}$/);
    expect(body.pop()).toBe(fence);
    expect(body.join("\n")).not.toContain(fence);
    const data = JSON.parse(body.join("\n"));
    const expected = { title: "One line " + "a".repeat(191), description, filePath, domain: "SECURITY" };
    expect(data.freshFinding).toMatchObject(expected);
    expect(data.candidates[0]).toEqual({ ...expected, id: "p2" });
    expect(data.candidates[1]).toMatchObject({ id: "p3", title: expected.title, description: "```````" });
  });

  it("names its repository and gives the model no tools", async () => {
    await matchSemantic([fresh("f1")], [prev("p1")], {
      ...matchContext,
      budgetUsd: 1,
    });

    expect(sendQualityPromptMock.mock.calls[0][2]).toMatchObject({
      repoPath: "/repo",
      cliTools: [],
    });
  });

  it("records auditResultId on semantic match usage rows", async () => {
    const res = await matchSemantic([fresh("f1")], [prev("p1")], {
      ...matchContext,
      budgetUsd: 1,
      usage: { userId: "user-1", projectId: "project-1", auditRunId: "run-1" },
    });

    expect(res.matches).toEqual([{ freshId: "f1", previousId: "p1" }]);
    expect(recordUsageMock).toHaveBeenCalledWith(expect.objectContaining({
      auditResultId: "result-1",
      kind: "RECONCILE_MATCH",
      costUsdOverride: undefined,
    }));
  });

  it("records CLI semantic match usage with zero cost override", async () => {
    sendQualityPromptMock.mockResolvedValue({
      response: {
        content: JSON.stringify({ matchedId: "p1" }),
        tokensUsed: 100,
        durationMs: 5,
        inputTokens: 90,
        outputTokens: 10,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        model: "cli",
      },
      viaCli: true,
    });

    await matchSemantic([fresh("f1")], [prev("p1")], {
      ...matchContext,
      budgetUsd: 1,
      usage: { userId: "user-1" },
    });

    expect(recordUsageMock).toHaveBeenCalledWith(expect.objectContaining({
      kind: "RECONCILE_MATCH",
      costUsdOverride: 0,
    }));
  });

  it("records managed OpenRouter semantic match usage with OpenRouter pricing", async () => {
    sendQualityPromptMock.mockResolvedValue({
      response: {
        content: JSON.stringify({ matchedId: "p1" }),
        tokensUsed: 100,
        durationMs: 5,
        inputTokens: 90,
        outputTokens: 10,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        model: "mimo/mimo-v2.5-pro:resolved",
      },
      viaCli: false,
    });

    const res = await matchSemantic([fresh("f1")], [prev("p1")], {
      ...matchContext,
      budgetUsd: 1,
      engine: "openrouter",
      model: "mimo/mimo-v2.5-pro",
      usage: { userId: "user-1", projectId: "project-1", auditRunId: "run-1" },
    });

    expect(computeOpenRouterCostMock).toHaveBeenCalledWith(
      "mimo/mimo-v2.5-pro:resolved",
      90,
      10
    );
    expect(recordUsageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "RECONCILE_MATCH",
        costUsdOverride: new Prisma.Decimal("0.25"),
      })
    );
    expect(res.costUsd).toBe("0.25");
  });

  describe("call cap", () => {
    // Every fresh finding has same-domain candidates and none matches, so each
    // one costs a live call and no candidate is consumed.
    const freshes = (count: number) =>
      Array.from({ length: count }, (_, i) => fresh(`f${i}`));
    const prevs = (count: number) =>
      Array.from({ length: count }, (_, i) => prev(`p${i}`));

    beforeEach(() => {
      delete process.env.AUDIT_RECONCILE_MATCH_MAX_CALLS;
    });

    it("stops a CLI match at 100 calls and leaves the rest unmatched (NEW)", async () => {
      const warn = vi.spyOn(log, "warn");
      const requestMatch = matcherReturning(null);

      const res = await matchSemantic(freshes(105), prevs(105), {
        ...matchContext,
        engine: "claude_cli",
        requestMatch,
      });

      expect(requestMatch).toHaveBeenCalledTimes(100);
      expect(res.matches).toEqual([]);
      expect(res.unmatchedDueToCallCap).toBe(5);
      expect(res.droppedDueToBudget).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        "[ReconcileMatch] semantic match call cap reached; residual treated as NEW",
        expect.objectContaining({ unmatchedDueToCallCap: 5, maxCalls: 100 })
      );
      warn.mockRestore();
    });

    it("caps a BYOK match, which the USD budget never gates", async () => {
      const requestMatch = matcherReturning(null);

      const res = await matchSemantic(freshes(105), prevs(105), {
        ...matchContext,
        budgetUsd: 0.0000001,
        keyConfig: { keySource: "byok", apiKey: "sk-test" },
        requestMatch,
      });

      expect(requestMatch).toHaveBeenCalledTimes(100);
      expect(res.unmatchedDueToCallCap).toBe(5);
      expect(res.droppedDueToBudget).toBe(0);
    });

    it("still applies a cached match once the cap is reached", async () => {
      process.env.AUDIT_RECONCILE_MATCH_MAX_CALLS = "1";
      // f0 is a live call; f1 hits the cap; f2 is answered from the cache.
      readMatchCacheMock
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ matchedPreviousId: "p2" });
      const requestMatch = matcherReturning(null);

      const res = await matchSemantic(freshes(3), prevs(3), {
        ...matchContext,
        engine: "claude_cli",
        requestMatch,
      });

      expect(requestMatch).toHaveBeenCalledTimes(1);
      expect(res.matches).toEqual([{ freshId: "f2", previousId: "p2" }]);
      expect(res.unmatchedDueToCallCap).toBe(1);
    });

    it("counts the residual against the budget, not the cap, when the budget stops first", async () => {
      const requestMatch = matcherReturning(null);

      const res = await matchSemantic(freshes(3), prevs(3), {
        ...matchContext,
        budgetUsd: 0.0000001,
        requestMatch,
      });

      expect(requestMatch).not.toHaveBeenCalled();
      expect(res.droppedDueToBudget).toBe(3);
      expect(res.unmatchedDueToCallCap).toBe(0);
    });
  });

  it("degrades a failed call to no match when the run is not canceled", async () => {
    const controller = new AbortController();
    sendQualityPromptMock.mockRejectedValueOnce(new Error("Engine execution failed"));

    const res = await matchSemantic([fresh("f1")], [prev("p1")], {
      ...matchContext,
      budgetUsd: 1,
      signal: controller.signal,
    });

    expect(res.matches).toEqual([]);
    expect(writeMatchCacheMock).not.toHaveBeenCalled();
  });
});

describe("matchSemantic — cancellation", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      DATABASE_URL: "postgresql://test@localhost/test",
      AUTH_SECRET: "secret",
    };
  });

  it("gives the signal to the quality call", async () => {
    const controller = new AbortController();

    await matchSemantic([fresh("f1")], [prev("p1")], {
      ...matchContext,
      budgetUsd: 1,
      signal: controller.signal,
    });

    expect(sendQualityPromptMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ signal: controller.signal })
    );
  });

  it("turns a failed call into AuditCanceledError once the signal is aborted", async () => {
    const controller = new AbortController();
    // The API SDKs reject an aborted request with their own error type.
    sendQualityPromptMock.mockImplementationOnce(async () => {
      controller.abort();
      throw new Error("Request was aborted.");
    });

    await expect(
      matchSemantic([fresh("f1"), fresh("f2")], [prev("p1"), prev("p2")], {
        ...matchContext,
        budgetUsd: 1,
        signal: controller.signal,
      })
    ).rejects.toBeInstanceOf(AuditCanceledError);

    expect(sendQualityPromptMock).toHaveBeenCalledTimes(1);
    expect(writeMatchCacheMock).not.toHaveBeenCalled();
  });

  it("lets an AuditCanceledError from a CLI call through", async () => {
    sendQualityPromptMock.mockRejectedValueOnce(new AuditCanceledError());

    await expect(
      matchSemantic([fresh("f1")], [prev("p1")], {
        ...matchContext,
        budgetUsd: 1,
        engine: "claude_cli",
      })
    ).rejects.toBeInstanceOf(AuditCanceledError);

    expect(writeMatchCacheMock).not.toHaveBeenCalled();
  });

  it("sends no further call once the signal is aborted", async () => {
    const controller = new AbortController();
    const requestMatch: SemanticMatchRequester = vi.fn(async () => {
      controller.abort();
      return { ok: true, matchedPreviousId: null, costUsd: new Prisma.Decimal(0) };
    });

    await expect(
      matchSemantic([fresh("f1"), fresh("f2")], [prev("p1"), prev("p2")], {
        ...matchContext,
        budgetUsd: 1,
        requestMatch,
        signal: controller.signal,
      })
    ).rejects.toBeInstanceOf(AuditCanceledError);

    expect(requestMatch).toHaveBeenCalledTimes(1);
  });
});
