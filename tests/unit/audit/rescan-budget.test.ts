import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    apiCall: vi.fn(),
    apiError: vi.fn(),
  },
}));

const mockSendPrompt = vi.hoisted(() => vi.fn());
const mockSendPromptViaCli = vi.hoisted(() => vi.fn());
const mockRecordUsage = vi.hoisted(() => vi.fn());
const mockReadFile = vi.hoisted(() => vi.fn());
const mockStat = vi.hoisted(() => vi.fn());
const mockRealpath = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: vi.fn(async () => ({ engine: "claude_api" })),
}));

vi.mock("@/lib/audit/models", () => ({
  getQualityModel: vi.fn(() => "claude-sonnet-4-6"),
}));

vi.mock("@/lib/audit/quality-llm", () => ({
  sendQualityPrompt: vi.fn(
    async (system: string, user: string, opts: { engine?: string; apiModel: string; repoPath?: string; cliTimeoutMs?: number; cliMaxTurns?: number }) => {
      if (opts.engine === "claude_cli" || opts.engine === "codex_cli") {
        const response = await mockSendPromptViaCli(system, user, opts.repoPath, {
          timeoutMs: opts.cliTimeoutMs,
          maxTurns: opts.cliMaxTurns,
        });
        return { response, viaCli: true };
      }
      const response = await mockSendPrompt(system, user, { model: opts.apiModel });
      return { response, viaCli: false };
    }
  ),
}));

vi.mock("@/lib/usage/record", () => ({
  recordUsage: mockRecordUsage,
}));

vi.mock("fs/promises", () => ({
  default: { readFile: mockReadFile, stat: mockStat, realpath: mockRealpath },
  readFile: mockReadFile,
  stat: mockStat,
  realpath: mockRealpath,
}));

import { rescanFindings } from "@/lib/audit/rescan";
import type { FindingForRescan } from "@/lib/audit/rescan";

// Conceptual findings (no filePath) keep the test off the filesystem entirely.
// Description size drives the content-aware pre-flight estimate: a "tiny" batch
// costs well under any moderate budget, a "huge" batch well over it — so the cap
// fires deterministically regardless of exact prompt-formatting overhead.
const TINY = "x";
const HUGE = "x".repeat(100_000);

const makeFinding = (id: string, description: string): FindingForRescan => ({
  id,
  title: `Finding ${id}`,
  description,
  filePath: null,
  lineNumber: null,
  codeSnippet: null,
  suggestion: null,
  severity: "HIGH",
  findingRef: id,
});

// Build N findings: first `cheapCount` tiny, the rest huge.
const buildFindings = (total: number, cheapCount: number): FindingForRescan[] =>
  Array.from({ length: total }, (_, i) =>
    makeFinding(`f${i}`, i < cheapCount ? TINY : HUGE)
  );

function validResponse(count: number) {
  return {
    content: JSON.stringify({
      results: Array.from({ length: count }, (_, i) => ({
        findingId: `f${i}`,
        verdict: "STILL_PRESENT",
        confidence: "HIGH",
        reasoning: "still there",
      })),
    }),
    tokensUsed: 41_500,
    inputTokens: 40_000,
    outputTokens: 1_500,
    model: "claude-sonnet-4-6",
    durationMs: 1000,
  };
}

describe("rescanFindings — reconcile rescan budget cap (B13)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.AUDIT_USE_CLI = "false";
    process.env.ANTHROPIC_API_KEY = "test-key";
    mockRealpath.mockImplementation(async (p) => String(p));
    mockStat.mockResolvedValue({ size: 50 } as ReturnType<typeof import("fs").statSync>);
    mockReadFile.mockResolvedValue("file content");
    mockSendPrompt.mockResolvedValue(validResponse(10));
    mockSendPromptViaCli.mockResolvedValue(validResponse(10));
  });

  it("returns the RescanRunResult shape", async () => {
    const run = await rescanFindings([makeFinding("f0", TINY)], "/repo", { budgetUsd: 1 });
    expect(run).toHaveProperty("results");
    expect(run).toHaveProperty("droppedDueToBudget", 0);
    expect(run).toHaveProperty("costUsd");
    expect(Array.isArray(run.results)).toBe(true);
  });

  it("stops sending once the budget is exhausted; remaining findings are dropped", async () => {
    // 40 findings → 4 batches. Batch 1 is cheap (fits $0.15), batches 2–4 are
    // huge (each far exceeds the remaining budget) → only batch 1 is sent.
    const findings = buildFindings(40, 10);

    const run = await rescanFindings(findings, "/repo", { budgetUsd: 0.15 });

    expect(mockSendPrompt).toHaveBeenCalledTimes(1);
    expect(run.results).toHaveLength(10);
    expect(run.droppedDueToBudget).toBe(30);
  });

  it("budget 0 disables the cap — every batch is sent", async () => {
    const findings = buildFindings(40, 40); // all tiny; only the cap could stop them
    mockSendPrompt.mockImplementation(async () => validResponse(10));

    const run = await rescanFindings(findings, "/repo", { budgetUsd: 0 });

    expect(mockSendPrompt).toHaveBeenCalledTimes(4);
    expect(run.droppedDueToBudget).toBe(0);
  });

  it("CLI engine never trips the cap and reports $0 managed cost", async () => {
    process.env.AUDIT_USE_CLI = "true";
    const findings = buildFindings(40, 0); // all huge — would blow any managed budget

    const run = await rescanFindings(findings, "/repo", {
      engine: "claude_cli",
      budgetUsd: 0.15,
    });

    expect(mockSendPromptViaCli).toHaveBeenCalledTimes(4);
    expect(mockSendPrompt).not.toHaveBeenCalled();
    expect(run.droppedDueToBudget).toBe(0);
    expect(run.costUsd).toBe("0");
  });

  it("BYOK-API run bypasses the cap (user's key, $0 platform spend)", async () => {
    const findings = buildFindings(40, 0); // all huge

    const run = await rescanFindings(findings, "/repo", {
      keyConfig: { keySource: "byok", apiKey: "sk-user" },
      budgetUsd: 0.15,
    });

    expect(mockSendPrompt).toHaveBeenCalledTimes(4);
    expect(run.droppedDueToBudget).toBe(0);
    expect(run.costUsd).toBe("0");
  });

  it("managed run accumulates real cost in costUsd", async () => {
    const run = await rescanFindings([makeFinding("f0", TINY)], "/repo", { budgetUsd: 1 });
    // 40k in @ $3/M + 1.5k out @ $15/M = $0.12 + $0.0225 = $0.1425
    expect(Number(run.costUsd)).toBeCloseTo(0.1425, 4);
  });
});
