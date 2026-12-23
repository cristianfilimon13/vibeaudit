import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AuditDomain, Prisma } from "@/generated/prisma";

// An OpenRouter run on the instance key with no model picked runs the client's
// default model. The per-phase cap pre-flight must price that same model: a
// price for an id that is not in the curated list throws, and the run fails
// before its first domain.
// Harness: the same mocks as runner-phase-plan.test.ts.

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

// runner.ts imports the refinement evidence rules' safe-read chain
// (tools/path-guard.ts → realpath). realpath must be a real named export, and
// Vite's builtin-module interop also needs a `default` mirroring the named
// exports, or its transform of that chain fails before any test in this file.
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

// The cap itself is covered in tests/unit/usage. Here it only records the price
// the pre-flight hands it and lets the run go on.
const mockAssertWithinCap = vi.hoisted(() => vi.fn());
vi.mock("@/lib/usage/enforce", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/usage/enforce")>();
  return {
    ...original,
    assertWithinCap: (...a: unknown[]) => mockAssertWithinCap(...a),
  };
});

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
import { sendPromptViaOpenRouter } from "@/lib/audit/openrouter-client";
import { resolveAuditBackend } from "@/lib/audit/backend";
import {
  defaultOpenRouterModelId,
  getOpenRouterModel,
} from "@/lib/audit/openrouter-models";
import { P90_TOKENS } from "@/lib/usage/pricing";

const mockSendPromptViaOpenRouter = vi.mocked(sendPromptViaOpenRouter);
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
      phases: [["ARCHITECTURE"]],
      detectedAt: "2026-11-25T00:00:00.000Z",
    },
  },
  useByok: false,
  lastIndexedSha: null,
  monthlyUsdCap: null,
  capOverrideUsd: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  // No live price list: the pre-flight prices from the curated fallback, and no
  // test reaches the network.
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  mockAcceptedRiskFindMany.mockResolvedValue([]);
  mockAuditRunUpdate.mockResolvedValue({});
  mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
  mockAuditResultUpsert.mockResolvedValue({ id: "result-1" });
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
    engine: "openrouter",
    backend: "openrouter",
    source: "auto",
  });
  mockAssertWithinCap.mockResolvedValue({
    ok: true,
    currentSpend: new Prisma.Decimal(0),
    effectiveCap: null,
  });
  mockAuditPromptFindMany.mockResolvedValue([
    {
      id: "prompt-ARCHITECTURE",
      domain: AuditDomain.ARCHITECTURE,
      name: "ARCHITECTURE",
      content: "Base content",
      version: 1,
      promptConfigs: [],
    },
  ]);
  mockDetectAuditPhases.mockResolvedValue({
    phases: [[AuditDomain.ARCHITECTURE]],
    detectedAt: new Date().toISOString(),
  });
  mockRevparse.mockResolvedValue("sha-current");
  redisMock.get.mockResolvedValue(null);
  redisMock.set.mockResolvedValue("OK");
  // Stop once the pre-flight has let the domain through to the engine.
  mockSendPromptViaOpenRouter.mockRejectedValue(new Error("stop after the pre-flight"));
  mockAuditRunFindUnique.mockResolvedValue({
    id: "run-1",
    branch: null,
    headSha: null,
    retryCount: 0,
    keySource: "managed",
    engine: "openrouter",
    engineModel: null,
    status: "PENDING",
    project,
    results: [],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("runAudit — OpenRouter run with no model on the instance key", () => {
  it("passes the phase pre-flight and reaches the engine", async () => {
    await runAudit("run-1");

    expect(mockAssertWithinCap).toHaveBeenCalled();
    expect(mockSendPromptViaOpenRouter).toHaveBeenCalled();
    const failedOnPrice = mockAuditRunUpdate.mock.calls.some((call) => {
      const data = (call[0] as { data: { errorMessage?: unknown } }).data;
      return typeof data.errorMessage === "string" && data.errorMessage.includes("Unknown OpenRouter model");
    });
    expect(failedOnPrice).toBe(false);
  });

  it("prices the model the client calls, the curated default", async () => {
    await runAudit("run-1");

    const model = getOpenRouterModel(defaultOpenRouterModelId());
    expect(model).toBeDefined();
    const pricing = model!.fallbackPricing;
    const expected = new Prisma.Decimal(P90_TOKENS.AUDIT_PER_DOMAIN.input)
      .times(pricing.promptPerToken)
      .plus(new Prisma.Decimal(P90_TOKENS.AUDIT_PER_DOMAIN.output).times(pricing.completionPerToken));

    const { estimatedCost } = mockAssertWithinCap.mock.calls[0][0] as {
      estimatedCost: Prisma.Decimal;
    };
    expect(estimatedCost.toString()).toBe(expected.toString());
  });
});
