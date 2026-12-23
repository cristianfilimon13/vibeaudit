import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AuditDomain } from "@/generated/prisma";

// A BYOK key rejected mid-run (KeyInvalidError) must flip
// User.anthropicApiKeyStatus to "invalid", FAIL the run with a clear reason, and
// NOT fall back to the managed key. This drives runAudit through a trimmed
// harness; anthropic-key is partial-mocked so resolveClaudeKeyForRun returns
// a BYOK config without real decryption, while KeyInvalidError stays real.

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
    resolveClaudeKeyForRun: (...a: unknown[]) =>
      mockResolveClaudeKeyForRun(...a),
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
const mockFindingFindMany = vi.hoisted(() => vi.fn());
const mockAcceptedRiskFindMany = vi.hoisted(() => vi.fn());
const mockUserUpdate = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
const mockApiUsageCreate = vi.hoisted(() => vi.fn());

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
      findMany: (...a: unknown[]) => mockFindingFindMany(...a),
    },
    acceptedRisk: { findMany: (...a: unknown[]) => mockAcceptedRiskFindMany(...a) },
    user: { update: (...a: unknown[]) => mockUserUpdate(...a) },
    apiUsage: {
      aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a),
      create: (...a: unknown[]) => mockApiUsageCreate(...a),
    },
  },
}));

import { runAudit } from "@/lib/audit/runner";
import { sendPrompt } from "@/lib/audit/claude-client";
import { sendPromptViaSdk } from "@/lib/audit/claude-sdk-client";
import { resolveAuditBackend } from "@/lib/audit/backend";
import { KeyInvalidError } from "@/lib/audit/anthropic-key";

const mockSendPrompt = vi.mocked(sendPrompt);
const mockSendPromptViaSdk = vi.mocked(sendPromptViaSdk);
const mockResolveAuditBackend = vi.mocked(resolveAuditBackend);

const byokProject = {
  id: "project-1",
  name: "BYOK Project",
  repoType: "filesystem",
  repoPath: "/repo",
  branch: "main",
  userId: "user-1",
  config: null,
  useByok: true,
  lastIndexedSha: null,
};

beforeEach(() => {
  vi.clearAllMocks();

  mockAuditRunFindUnique.mockResolvedValue({
    id: "run-1",
    branch: null,
    headSha: null,
    retryCount: 0,
    keySource: "byok",
    status: "PENDING",
    project: byokProject,
    results: [],
  });
  mockAcceptedRiskFindMany.mockResolvedValue([]);
  mockAuditRunUpdate.mockResolvedValue({});
  mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
  mockAuditResultUpsert.mockResolvedValue({ id: "result-err" });
  mockAuditResultFindMany.mockResolvedValue([]);
  mockFindingDeleteMany.mockResolvedValue({ count: 0 });
  mockFindingFindMany.mockResolvedValue([]);
  mockUserUpdate.mockResolvedValue({});
  mockApiUsageCreate.mockResolvedValue({ id: "usage-1" });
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
  mockResolveClaudeKeyForRun.mockResolvedValue({
    source: "byok",
    apiKey: "sk-byok-test",
  });
  mockAuditPromptFindMany.mockResolvedValue([
    {
      id: "prompt-ARCHITECTURE",
      domain: "ARCHITECTURE",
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
});

afterEach(() => {
  vi.useRealTimers();
});

describe("runAudit — BYOK key rejected mid-run", () => {
  beforeEach(() => {
    mockSendPrompt.mockRejectedValue(new KeyInvalidError(401));
  });

  it("flips User.anthropicApiKeyStatus to invalid", async () => {
    await runAudit("run-1");

    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { anthropicApiKeyStatus: "invalid" },
    });
  });

  it("FAILs the run with a clear, user-readable reason", async () => {
    await runAudit("run-1");

    const failCall = mockAuditRunUpdateMany.mock.calls.find(
      (c) => (c[0] as { data?: { status?: string } })?.data?.status === "FAILED"
    );
    expect(failCall).toBeDefined();
    const data = (failCall![0] as { data: { errorMessage: string } }).data;
    expect(data.errorMessage).toMatch(/key was rejected/i);
    expect(data.errorMessage).toMatch(/test or replace/i);
  });

  it("does not fall back to the managed key and never advances to PARSING", async () => {
    await runAudit("run-1");

    // No managed retry: the BYOK key was the only key resolved, and the run
    // failed instead of re-issuing the call on the platform key.
    expect(mockResolveClaudeKeyForRun).toHaveBeenCalledTimes(1);
    const wentParsing = mockAuditRunUpdateMany.mock.calls.some(
      (c) => (c[0] as { data?: { status?: string } })?.data?.status === "PARSING"
    );
    expect(wentParsing).toBe(false);
  });

  it("only flips the key status once even though the rejection is fatal", async () => {
    await runAudit("run-1");
    expect(mockUserUpdate).toHaveBeenCalledTimes(1);
  });
});

// The SDK engine (claude_sdk) is also BYOK-capable. sdk-loop now throws the same
// KeyInvalidError on a BYOK auth failure, so the runner must flip + FAIL exactly
// as on the claude_api path — engine-agnostic.
describe("runAudit — BYOK key rejected mid-run on the claude_sdk engine", () => {
  beforeEach(() => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "auto",
    });
    mockSendPromptViaSdk.mockRejectedValue(new KeyInvalidError(403));
  });

  it("flips the key status and FAILs the run (no managed fallback)", async () => {
    await runAudit("run-1");

    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { anthropicApiKeyStatus: "invalid" },
    });
    const failCall = mockAuditRunUpdateMany.mock.calls.find(
      (c) => (c[0] as { data?: { status?: string } })?.data?.status === "FAILED"
    );
    expect(failCall).toBeDefined();
    const wentParsing = mockAuditRunUpdateMany.mock.calls.some(
      (c) => (c[0] as { data?: { status?: string } })?.data?.status === "PARSING"
    );
    expect(wentParsing).toBe(false);
  });
});

// The SDK loop bills a turn, then the next turn gets a 401: the rejection
// carries the usage already paid. The user pays a BYOK provider directly, so the
// row costs the platform nothing, but the tokens still reach the ledger.
describe("runAudit — BYOK key rejected after a paid SDK turn", () => {
  beforeEach(() => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "auto",
    });
    mockSendPromptViaSdk.mockRejectedValueOnce(
      new KeyInvalidError(401, undefined, {
        partialResult: {
          content: "",
          tokensUsed: 160,
          inputTokens: 120,
          outputTokens: 40,
          cacheReadInputTokens: 7,
          cacheCreationInputTokens: 3,
          model: "claude-sonnet-4-20250514",
          durationMs: 100,
          turnCount: 1,
          toolCalls: [],
          exhaustedMaxTurns: false,
        },
      })
    );
    // The runner tries the domain a second time. The key is rejected on its
    // first turn, so that attempt has billed nothing.
    mockSendPromptViaSdk.mockRejectedValue(new KeyInvalidError(401));
  });

  it("records exactly one lost-work row with the paid tokens at zero cost", async () => {
    await runAudit("run-1");

    expect(mockApiUsageCreate).toHaveBeenCalledOnce();
    const row = mockApiUsageCreate.mock.calls[0][0].data;
    expect(row).toMatchObject({
      userId: "user-1",
      projectId: "project-1",
      auditRunId: "run-1",
      kind: "AUDIT",
      model: "claude-sonnet-4-20250514",
      inputTokens: 120,
      outputTokens: 40,
      cacheReadTokens: 7,
      cacheCreationTokens: 3,
      metadata: {
        lostWork: true,
        trigger: "runner_retry",
        retryAttempt: 1,
        domain: "ARCHITECTURE",
      },
    });
    expect(row.costUsd.toString()).toBe("0");
    expect(row.auditResultId).toBeUndefined();
  });

  it("still flips the key status to invalid and FAILs the run", async () => {
    await runAudit("run-1");

    expect(mockUserUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: "user-1" },
      data: { anthropicApiKeyStatus: "invalid" },
    });
    const failCall = mockAuditRunUpdateMany.mock.calls.find(
      (c) => (c[0] as { data?: { status?: string } })?.data?.status === "FAILED"
    );
    expect(failCall).toBeDefined();
  });
});
