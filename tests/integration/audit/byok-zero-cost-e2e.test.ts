/**
 * byok-cost-attribution.test.ts mocks
 * rescanFindings + matchSemantic wholesale, so it only proves the keyConfig is
 * threaded — not that the real functions emit $0. This test runs the REAL
 * matchSemantic + rescanFindings with ONLY the LLM transport (sendQualityPrompt)
 * mocked, and asserts every recorded api_usage row for a BYOK run is $0 platform
 * spend (costUsdOverride: 0). A drift in either leaf's cost predicate breaks here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { sendQualityPrompt } from "@/lib/audit/quality-llm";

const mockSendQualityPrompt = vi.hoisted(() => vi.fn());
const mockRecordUsage = vi.hoisted(() => vi.fn());
const mockReadFile = vi.hoisted(() => vi.fn());
const mockStat = vi.hoisted(() => vi.fn());
const mockRealpath = vi.hoisted(() => vi.fn());

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: async (...args: Parameters<typeof sendQualityPrompt>) => {
    if (!args[2].repoPath) throw new Error("Quality call needs the repository path");
    return mockSendQualityPrompt(...args);
  },
}));
vi.mock("@/lib/usage/record", () => ({
  recordUsage: (...a: unknown[]) => mockRecordUsage(...a),
}));
vi.mock("@/lib/audit/models", () => ({ getQualityModel: () => "claude-sonnet-4-6" }));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_RECONCILE_RESCAN_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.5,
  }),
}));
// No Redis in unit env — caches are misses and writes are no-ops.
vi.mock("@/lib/audit/lineage/match-cache", () => ({
  getMatchCacheKey: () => "k",
  readMatchCache: vi.fn(async () => null),
  writeMatchCache: vi.fn(async () => {}),
}));
vi.mock("fs/promises", () => ({
  default: { readFile: mockReadFile, stat: mockStat, realpath: mockRealpath },
  readFile: mockReadFile,
  stat: mockStat,
  realpath: mockRealpath,
}));

import { rescanFindings, type FindingForRescan } from "@/lib/audit/rescan";
import {
  matchSemantic,
  type SemanticFresh,
  type SemanticPrev,
} from "@/lib/audit/lineage/match-semantic";

const BYOK = { keySource: "byok" as const, apiKey: "sk-test" };
const USAGE = { userId: "u1", projectId: "p1", auditRunId: "r1" };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ANTHROPIC_API_KEY = "";
  mockRecordUsage.mockResolvedValue(undefined);
  mockRealpath.mockImplementation(async (p) => String(p));
  mockStat.mockResolvedValue({ size: 50 });
  mockReadFile.mockResolvedValue("file content");
  // viaCli false → the API path; the $0 must come from the BYOK predicate, not CLI.
  mockSendQualityPrompt.mockResolvedValue({
    response: {
      content: JSON.stringify({ matchedId: "p1" }),
      inputTokens: 500,
      outputTokens: 80,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      model: "claude-sonnet-4-6",
      tokensUsed: 580,
      durationMs: 5,
    },
    viaCli: false,
  });
});

afterEach(() => {
  delete process.env.ANTHROPIC_API_KEY;
});

describe("BYOK end-to-end: real reconcile leaves record $0 platform spend", () => {
  it("rescanFindings (real) records costUsdOverride: 0 for a BYOK run", async () => {
    const findings: FindingForRescan[] = [
      { id: "f1", title: "a", description: "d", filePath: "src/a.ts", lineNumber: 1, codeSnippet: null, suggestion: null, severity: "HIGH", findingRef: "r1" },
      { id: "f2", title: "b", description: "d", filePath: "src/b.ts", lineNumber: 1, codeSnippet: null, suggestion: null, severity: "HIGH", findingRef: "r2" },
    ];
    mockSendQualityPrompt.mockResolvedValue({
      response: {
        content: JSON.stringify({ results: [] }),
        inputTokens: 500,
        outputTokens: 80,
        model: "claude-sonnet-4-6",
        tokensUsed: 580,
        durationMs: 5,
      },
      viaCli: false,
    });

    const result = await rescanFindings(findings, "/repo", {
      engine: "claude_api",
      keyConfig: BYOK,
      usage: { ...USAGE, trigger: "manual_recheck" },
    });

    expect(mockRecordUsage).toHaveBeenCalled();
    for (const call of mockRecordUsage.mock.calls) {
      expect(call[0]).toMatchObject({ costUsdOverride: 0 });
    }
    // Aggregate notional cost reported is $0 too (reconciles with the ledger).
    expect(result.costUsd).toBe("0");
  });

  it("matchSemantic (real) records costUsdOverride: 0 for a BYOK run", async () => {
    const fresh: SemanticFresh = {
      id: "f1", lineageKey: "lk1", domain: "SECURITY", auditResultId: "ar1",
      filePath: "src/a.ts", title: "x", description: "d",
    };
    const prev: SemanticPrev = {
      id: "p1", domain: "SECURITY", filePath: "src/a.ts", title: "y", description: "d",
    };

    const result = await matchSemantic([fresh], [prev], {
      previousRunId: "prev-run",
      repoPath: "/repo",
      engine: "claude_api",
      keyConfig: BYOK,
      usage: USAGE,
    });

    expect(mockRecordUsage).toHaveBeenCalled();
    for (const call of mockRecordUsage.mock.calls) {
      expect(call[0]).toMatchObject({ costUsdOverride: 0 });
    }
    expect(result.costUsd).toBe("0");
  });
});
