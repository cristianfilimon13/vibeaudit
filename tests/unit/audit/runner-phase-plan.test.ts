import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AuditDomain } from "@/generated/prisma";

// The run page names the domain in progress from the run's phase plan and
// `currentPhase`. The plan must be the one this execution walks: the project's
// phases and the active prompts can change while the run is in flight, so the
// runner writes its plan on the run before it records the first phase.
// Harness: the same mocks as runner-keysource-immutability.test.ts.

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

vi.mock("@/lib/audit/claude-client", () => ({ sendPrompt: vi.fn() }));
vi.mock("@/lib/audit/claude-sdk-client", () => ({ sendPromptViaSdk: vi.fn() }));
vi.mock("@/lib/audit/sdk-loop", () => ({
  SdkLoopError: class SdkLoopError extends Error {},
}));
vi.mock("@/lib/audit/codex-cli-client", () => ({ sendPromptViaCodexCli: vi.fn() }));
// Mock the OpenRouter client so the real `openai` SDK (default-imports
// fs/promises) is never pulled into this suite's partial fs/promises mock.
vi.mock("@/lib/audit/openrouter-client", () => ({
  sendPromptViaOpenRouter: vi.fn(),
  sendOpenRouterCompletion: vi.fn(),
}));

const mockRevparse = vi.hoisted(() => vi.fn());
vi.mock("@/lib/repo/git-head", () => ({ readRepoRootHeadSha: mockRevparse }));

vi.mock("@/lib/audit/backend", () => ({ resolveAuditBackend: vi.fn() }));

const mockResolveClaudeKeyForRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/anthropic-key", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/lib/audit/anthropic-key")>();
  return {
    ...original,
    resolveClaudeKeyForRun: (...a: unknown[]) => mockResolveClaudeKeyForRun(...a),
  };
});

vi.mock("@/lib/audit/context-builder", () => ({
  buildContext: vi.fn().mockResolvedValue("## context"),
  createContextSession: vi.fn(() => ({
    filesByRepo: new Map(),
    checkoutPromises: new Map(),
  })),
}));

vi.mock("@/lib/audit/parser", () => ({ parseAuditResult: vi.fn() }));

const mockDetectAuditPhases = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/phase-detector", () => ({
  detectAuditPhases: (...a: unknown[]) => mockDetectAuditPhases(...a),
}));

vi.mock("@/lib/audit/static-analyzers", () => ({
  runStaticAnalyzers: vi
    .fn()
    .mockResolvedValue({ findings: [], diagnostics: [], results: [] }),
  renderStaticAnalyzerEvidence: vi.fn().mockReturnValue(""),
  findingsForDomain: vi.fn().mockReturnValue([]),
  persistStaticFindingsForResult: vi.fn().mockResolvedValue(0),
}));

// Option A+ pulled the refinement evidence rules' safe-read chain
// (tools/path-guard.ts → realpath) into runner.ts's import graph via
// refineAuditRun. realpath must be a real named export (not just access), and
// Vite's builtin-module interop additionally requires a `default` mirroring
// the named exports, or its transform of that chain fails before any test in
// this file runs.
vi.mock("fs/promises", () => {
  const mod = {
    access: vi.fn().mockResolvedValue(undefined),
    realpath: vi.fn(async (p: string) => p),
  };
  return { ...mod, default: mod };
});
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ AUDIT_GRAPH_INDEXING_ENABLED: false }),
}));

const redisMock = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => redisMock }));
vi.mock("@/lib/audit/graph/fresh", () => ({
  ensureGraphFresh: vi.fn().mockResolvedValue({ status: "no-graph" }),
}));
vi.mock("@/lib/audit/graph/context", () => ({
  buildGraphContext: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/github/repo-manager", () => ({
  resolveLocalPath: (p: { repoPath: string }) => p.repoPath,
  fetchLatest: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/github/ensure-safe-clone", () => ({ ensureSafeClone: async () => {} }));

vi.mock("@/lib/github/credentials", () => ({
  getCredentialForProject: vi.fn().mockResolvedValue({ kind: "fs" }),
  SourceDisconnectedError: class extends Error {},
}));

const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdateMany = vi.hoisted(() => vi.fn());
const mockAuditPromptFindMany = vi.hoisted(() => vi.fn());
const mockAuditResultUpsert = vi.hoisted(() => vi.fn());
const mockAuditResultFindMany = vi.hoisted(() => vi.fn());
const mockFindingDeleteMany = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());
const mockAcceptedRiskFindMany = vi.hoisted(() => vi.fn());
const mockUserUpdate = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditRun: {
      findUnique: (...a: unknown[]) => mockAuditRunFindUnique(...a),
      update: (...a: unknown[]) => mockAuditRunUpdate(...a),
      updateMany: (...a: unknown[]) => mockAuditRunUpdateMany(...a),
    },
    auditPrompt: { findMany: (...a: unknown[]) => mockAuditPromptFindMany(...a) },
    auditResult: {
      upsert: (...a: unknown[]) => mockAuditResultUpsert(...a),
      findMany: (...a: unknown[]) => mockAuditResultFindMany(...a),
    },
    finding: {
      deleteMany: (...a: unknown[]) => mockFindingDeleteMany(...a),
      groupBy: (...a: unknown[]) => mockFindingGroupBy(...a),
    },
    acceptedRisk: { findMany: (...a: unknown[]) => mockAcceptedRiskFindMany(...a) },
    user: { update: (...a: unknown[]) => mockUserUpdate(...a) },
    apiUsage: { aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a) },
  },
}));

import { runAudit } from "@/lib/audit/runner";
import { sendPrompt } from "@/lib/audit/claude-client";
import { resolveAuditBackend } from "@/lib/audit/backend";

const mockSendPrompt = vi.mocked(sendPrompt);
const mockResolveAuditBackend = vi.mocked(resolveAuditBackend);

const project = {
  id: "project-1",
  name: "Project",
  repoType: "filesystem",
  repoPath: "/repo",
  branch: "main",
  userId: "user-1",
  config: {
    auditPhases: {
      phases: [["ARCHITECTURE"], ["SECURITY", "LOGGING"]],
      detectedAt: "2026-11-25T00:00:00.000Z",
    },
  },
  useByok: true,
  lastIndexedSha: null,
  monthlyUsdCap: null,
  capOverrideUsd: null,
};

function updateData() {
  return mockAuditRunUpdate.mock.calls.map(
    (call) => (call[0] as { data: Record<string, unknown> }).data
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAcceptedRiskFindMany.mockResolvedValue([]);
  mockAuditRunUpdate.mockResolvedValue({});
  mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
  mockAuditResultUpsert.mockResolvedValue({ id: "result-err" });
  // The stored results the last step grades: without one, the run fails.
  mockAuditResultFindMany.mockResolvedValue([
    {
      id: "result-1",
      grade: "B",
      gradeRefined: "B",
      findingsCompleteAt: null,
      createdAt: new Date("2026-11-25T00:00:00.000Z"),
      auditPrompt: { domain: AuditDomain.ARCHITECTURE },
    },
  ]);
  mockFindingDeleteMany.mockResolvedValue({ count: 0 });
  mockFindingGroupBy.mockResolvedValue([]);
  mockUserUpdate.mockResolvedValue({});
  mockApiUsageAggregate.mockResolvedValue({
    _sum: {
      costUsd: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
  });
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_api",
    backend: "claude_api",
    source: "auto",
  });
  // Artificial mismatch: resolver returns byok while run.keySource is managed.
  // byok keeps the managed cap path (computeEffectiveCap/assertWithinCap) out.
  mockResolveClaudeKeyForRun.mockResolvedValue({
    source: "byok",
    apiKey: "sk-test",
  });
  // LOGGING has no active prompt: the stored phases name it, the runner skips it.
  mockAuditPromptFindMany.mockResolvedValue(
    (["ARCHITECTURE", "SECURITY"] as const).map((domain) => ({
      id: `prompt-${domain}`,
      domain,
      name: domain,
      content: "Base content",
      version: 1,
      promptConfigs: [],
    }))
  );
  mockDetectAuditPhases.mockResolvedValue({
    phases: [[AuditDomain.ARCHITECTURE]],
    detectedAt: new Date().toISOString(),
  });
  mockRevparse.mockResolvedValue("sha-current");
  redisMock.get.mockResolvedValue(null);
  redisMock.set.mockResolvedValue("OK");
  // Make the domain fail fast — key resolution already happened by then.
  mockSendPrompt.mockRejectedValue(new Error("stop after key resolution"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("runAudit — phase plan", () => {
  it("writes the phases it walks on the run, before the first phase", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: null,
      headSha: null,
      retryCount: 0,
      keySource: "byok",
      engine: "claude_api",
      status: "PENDING",
      project,
      results: [],
    });

    await runAudit("run-1");

    const data = updateData();
    const planWrite = data.findIndex((d) => d.phasePlan !== undefined);
    const firstPhaseWrite = data.findIndex((d) => d.currentPhase !== undefined);
    expect(planWrite).toBeGreaterThanOrEqual(0);
    expect(data[planWrite].phasePlan).toEqual([
      [AuditDomain.ARCHITECTURE],
      [AuditDomain.SECURITY],
    ]);
    expect(planWrite).toBeLessThan(firstPhaseWrite);
    // The run names its engine already: the plan write leaves it alone.
    expect(data[planWrite]).not.toHaveProperty("engine");
  });

  it("records the engine it resolved on a run that names none, with the plan", async () => {
    // The page reads the engine to tell a serial walk from a parallel one.
    // beforeEach: the instance setting resolves to claude_api.
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: null,
      headSha: null,
      retryCount: 0,
      keySource: "byok",
      engine: null,
      status: "PENDING",
      project,
      results: [],
    });

    await runAudit("run-1");

    const planWrite = updateData().find((d) => d.phasePlan !== undefined);
    expect(planWrite?.engine).toBe("claude_api");
  });
});
