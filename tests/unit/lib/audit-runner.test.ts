import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AuditDomain, FindingSeverity, Prisma } from "@/generated/prisma";
import { prepareAuditPromptContent } from "@/lib/audit/prompt-sanitizer";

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

vi.mock("@/lib/audit/claude-client", () => ({
  sendPrompt: vi.fn(),
}));

vi.mock("@/lib/audit/claude-sdk-client", () => ({
  sendPromptViaSdk: vi.fn(),
}));

vi.mock("@/lib/audit/sdk-loop", () => ({
  SdkLoopError: class SdkLoopError extends Error {
    constructor(message: string, readonly partialResult: unknown) {
      super(message);
      this.name = "SdkLoopError";
    }
  },
}));

vi.mock("@/lib/audit/codex-cli-client", () => ({
  sendPromptViaCodexCli: vi.fn(),
}));

vi.mock("@/lib/audit/claude-cli-client", () => ({
  sendPromptViaCli: vi.fn(),
}));

// runAudit watches its own run for cancellation. The watcher owns a
// DB poller, so the suite drives the signal directly instead of faking status rows.
const mockWatchRunCancellation = vi.hoisted(() => vi.fn());

vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: (...args: unknown[]) => mockWatchRunCancellation(...args),
  CANCELLATION_POLL_MS: 15_000,
}));

// Mock the OpenRouter engine client like the other engine clients so
// the real `openai` SDK (which default-imports fs/promises) is never loaded into
// this suite's partial fs/promises mock.
vi.mock("@/lib/audit/openrouter-client", () => ({
  sendPromptViaOpenRouter: vi.fn(),
  sendOpenRouterCompletion: vi.fn(),
}));

// A failed OpenRouter attempt is priced after the fact. The price is stubbed so
// no case reaches the live OpenRouter model list; the pre-flight cost stays real.
const mockPriceOpenRouterCall = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/openrouter-pricing", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/audit/openrouter-pricing")>()),
  priceOpenRouterCall: (...args: unknown[]) => mockPriceOpenRouterCall(...args),
}));

const mockRevparse = vi.hoisted(() => vi.fn());

vi.mock("@/lib/repo/git-head", () => ({ readRepoRootHeadSha: mockRevparse }));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: vi.fn(),
}));

vi.mock("@/lib/crypto/anthropic-key-encryption", () => ({
  decryptAnthropicKey: () => "test-user-key",
}));

vi.mock("@/lib/audit/context-builder", () => ({
  buildContext: vi.fn(),
  createContextSession: vi.fn(() => ({ filesByRepo: new Map(), checkoutPromises: new Map() })),
}));

vi.mock("@/lib/audit/parser", () => ({
  parseAuditResult: vi.fn(),
}));

const mockDetectAuditPhases = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/phase-detector", () => ({
  detectAuditPhases: (...args: unknown[]) => mockDetectAuditPhases(...args),
}));

vi.mock("@/lib/audit/static-analyzers", () => ({
  runStaticAnalyzers: vi.fn().mockResolvedValue({
    findings: [],
    diagnostics: [],
    results: [],
  }),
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

// Graph indexing is off unless a test turns it on (the graph store cases).
// Domain matching is off unless a test turns it on (the runSingleDomain cases).
const graphEnv = vi.hoisted(() => ({ indexingEnabled: false, domainMatchEnabled: false }));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_GRAPH_INDEXING_ENABLED: graphEnv.indexingEnabled,
    AUDIT_DOMAIN_MATCH_ENABLED: graphEnv.domainMatchEnabled,
  }),
}));

// runSingleDomain hands its result to refinement and to the domain match. Both
// are mocked so the cases can read the signal each one receives.
const mockRefineAuditRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/refinement", () => ({
  refineAuditRun: (...args: unknown[]) => mockRefineAuditRun(...args),
}));

const mockRunDomainMatch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/domain-match/service", () => ({
  runDomainMatch: (...args: unknown[]) => mockRunDomainMatch(...args),
}));

vi.mock("@/lib/repo/fs-working-copy", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/repo/fs-working-copy")>()),
  materializeFsWorkingCopy: vi.fn().mockResolvedValue(undefined),
}));

const redisMock = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => redisMock,
}));

const mockEnsureGraphFresh = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ status: "no-graph" })
);
vi.mock("@/lib/audit/graph/fresh", () => ({
  ensureGraphFresh: mockEnsureGraphFresh,
}));

vi.mock("@/lib/audit/graph/context", () => ({
  buildGraphContext: vi.fn().mockResolvedValue(null),
}));

// The tool loops read the code graph from the project's store, located by id.
const mockGetGraphStoreDbPath = vi.hoisted(() =>
  vi.fn((projectId: string) => `/clones/graphs/${projectId}/graph.sqlite`)
);
vi.mock("@/lib/audit/graph/paths", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/audit/graph/paths")>()),
  getGraphStoreDbPath: (projectId: string) => mockGetGraphStoreDbPath(projectId),
}));

const mockResolveLocalPath = vi.fn();
const mockFetchLatest = vi.fn();

vi.mock("@/lib/github/repo-manager", () => ({
  resolveLocalPath: (p: { repoType: string; repoPath: string; id: string }) =>
    mockResolveLocalPath(p),
  fetchProjectBranch: (opts: unknown) => mockFetchLatest(opts),
}));

const mockEnsureSafeClone = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/ensure-safe-clone", () => ({
  ensureSafeClone: (...args: unknown[]) => mockEnsureSafeClone(...args),
}));

const mockGetCredentialForProject = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/credentials", () => {
  class SourceDisconnectedError extends Error {
    constructor(
      projectId: string,
      public readonly reason: "source_disconnected" | "installation_suspended"
    ) {
      super(`disconnected ${projectId}`);
    }
  }

  return {
    getCredentialForProject: (...args: unknown[]) =>
      mockGetCredentialForProject(...args),
    SourceDisconnectedError,
  };
});

const mockAuditRunUpdate = vi.fn();
const mockAuditRunUpdateMany = vi.fn();
const mockAuditRunFindUnique = vi.fn();
const mockAuditRunFindFirst = vi.fn();
const mockAuditPromptFindMany = vi.fn();
const mockAuditPromptFindFirst = vi.fn();
const mockProjectFindFirst = vi.fn();
const mockAuditResultCreate = vi.fn();
const mockAuditResultFindMany = vi.fn();
const mockAuditResultFindFirst = vi.fn();
const mockAuditResultUpdate = vi.fn();
const mockAuditResultUpdateMany = vi.fn();
const mockAuditResultUpsert = vi.fn();
const mockAuditResultDelete = vi.fn();
const mockFindingCreateMany = vi.fn();
const mockStaticFindingCreate = vi.fn();
const mockFindingDeleteMany = vi.fn();
const mockFindingFindMany = vi.fn();
const mockFindingUpdateMany = vi.fn();
const mockAcceptedRiskFindMany = vi.fn();
const mockUserFindUnique = vi.fn();
const mockProjectFindUnique = vi.fn().mockResolvedValue({
  createdAt: new Date(),
  monthlyUsdCap: null,
  capOverrideUsd: null,
  capOverrideExpiresAt: null,
});
const mockApiUsageAggregate = vi
  .fn()
  .mockResolvedValue({
    _sum: {
      costUsd: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
  });
const mockApiUsageCreate = vi.fn().mockResolvedValue({ id: "usage-1" });
const mockApiUsageFindMany = vi.fn().mockResolvedValue([]);
const mockApiUsageUpdate = vi.fn().mockResolvedValue({});

const transactionClient = {
  auditResult: {
    create: mockAuditResultCreate,
    update: async ({ where }: { where: { id: string } }) => ({ id: where.id }),
    updateMany: async () => ({ count: 0 }),
  },
  finding: {
    createMany: mockFindingCreateMany,
    findFirst: async () => null,
    create: mockStaticFindingCreate,
    updateMany: async () => ({ count: 0 }),
  },
};

const mockTransaction = vi.fn((write: (tx: typeof transactionClient) => Promise<unknown>) =>
  write(transactionClient)
);

const readModel = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    appSetting: { findUnique: readModel },
    $transaction: (write: (tx: typeof transactionClient) => Promise<unknown>) => mockTransaction(write),
    auditRun: {
      findUnique: (...args: unknown[]) => mockAuditRunFindUnique(...args),
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
      update: (...args: unknown[]) => mockAuditRunUpdate(...args),
      updateMany: (...args: unknown[]) => mockAuditRunUpdateMany(...args),
    },
    auditPrompt: {
      findMany: (...args: unknown[]) => mockAuditPromptFindMany(...args),
      findFirst: (...args: unknown[]) => mockAuditPromptFindFirst(...args),
    },
    auditResult: {
      create: (...args: unknown[]) => mockAuditResultCreate(...args),
      findMany: (...args: unknown[]) => mockAuditResultFindMany(...args),
      findFirst: (...args: unknown[]) => mockAuditResultFindFirst(...args),
      update: (...args: unknown[]) => mockAuditResultUpdate(...args),
      updateMany: (...args: unknown[]) => mockAuditResultUpdateMany(...args),
      upsert: (...args: unknown[]) => mockAuditResultUpsert(...args),
      delete: (...args: unknown[]) => mockAuditResultDelete(...args),
    },
    finding: {
      createMany: (...args: unknown[]) => mockFindingCreateMany(...args),
      deleteMany: (...args: unknown[]) => mockFindingDeleteMany(...args),
      findMany: (...args: unknown[]) => mockFindingFindMany(...args),
      groupBy: async () => [],
      updateMany: (...args: unknown[]) => mockFindingUpdateMany(...args),
    },
    acceptedRisk: {
      findMany: (...args: unknown[]) => mockAcceptedRiskFindMany(...args),
    },
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
    },
    project: {
      findUnique: (...args: unknown[]) => mockProjectFindUnique(...args),
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
    },
    apiUsage: {
      aggregate: (...args: unknown[]) => mockApiUsageAggregate(...args),
      create: (...args: unknown[]) => mockApiUsageCreate(...args),
      findMany: (...args: unknown[]) => mockApiUsageFindMany(...args),
      update: (...args: unknown[]) => mockApiUsageUpdate(...args),
    },
  },
}));

import { materializeFsWorkingCopy } from "@/lib/repo/fs-working-copy";
import { runAudit, runSingleDomain } from "@/lib/audit/runner";
import { log } from "@/lib/logger";
import { sendPrompt } from "@/lib/audit/claude-client";
import { sendPromptViaSdk } from "@/lib/audit/claude-sdk-client";
import { sendPromptViaCodexCli } from "@/lib/audit/codex-cli-client";
import { sendPromptViaCli } from "@/lib/audit/claude-cli-client";
import { sendPromptViaOpenRouter } from "@/lib/audit/openrouter-client";
import { AuditCanceledError } from "@/lib/audit/cancellation";
import { SdkLoopError } from "@/lib/audit/sdk-loop";
import { OpenRouterLoopError } from "@/lib/audit/openrouter-loop";
import { resolveAuditBackend } from "@/lib/audit/backend";
import { buildContext, createContextSession } from "@/lib/audit/context-builder";
import { parseAuditResult } from "@/lib/audit/parser";
import { TEXT_FIELD_MAX_CHARS } from "@/lib/audit/text-limits";
import * as secretRedaction from "@/lib/audit/secret-redaction";
import { persistStaticFindingsForResult as writeStaticFindings } from "@/lib/audit/static-analyzers/persistence";
import {
  findingsForDomain,
  persistStaticFindingsForResult,
  renderStaticAnalyzerEvidence,
  runStaticAnalyzers,
  type StaticAnalyzerFinding,
  type StaticAnalyzerReport,
} from "@/lib/audit/static-analyzers";

const mockSendPrompt = vi.mocked(sendPrompt);
const mockSendPromptViaSdk = vi.mocked(sendPromptViaSdk);
const mockSendPromptViaCodexCli = vi.mocked(sendPromptViaCodexCli);
const mockSendPromptViaCli = vi.mocked(sendPromptViaCli);
const mockSendPromptViaOpenRouter = vi.mocked(sendPromptViaOpenRouter);
const mockResolveAuditBackend = vi.mocked(resolveAuditBackend);
const mockBuildContext = vi.mocked(buildContext);
const mockParseAuditResult = vi.mocked(parseAuditResult);
const mockRunStaticAnalyzers = vi.mocked(runStaticAnalyzers);
const mockRenderStaticAnalyzerEvidence = vi.mocked(renderStaticAnalyzerEvidence);
const mockFindingsForDomain = vi.mocked(findingsForDomain);
const mockPersistStaticFindingsForResult = vi.mocked(
  persistStaticFindingsForResult
);

// Cap columns mirror the real Project model (always present, null = uncapped) —
// runAudit reads them off the included project for the null-cap warn.
const mockCapFields = {
  monthlyUsdCap: null,
  capOverrideUsd: null,
  capOverrideExpiresAt: null,
};

const mockProject = {
  id: "project-1",
  name: "Test Project",
  repoType: "filesystem",
  repoPath: "/repo",
  branch: "main",
  userId: "user-1",
  config: null,
  useByok: false,
  lastIndexedSha: null,
  ...mockCapFields,
};

const mockGithubProject = {
  id: "project-2",
  name: "GitHub Project",
  repoType: "github_pat",
  repoPath: "https://github.com/me/repo.git",
  branch: "main",
  userId: "user-1",
  config: null,
  useByok: false,
  ...mockCapFields,
};

const makePrompt = (domain: string, overrides?: object) => ({
  id: `prompt-${domain}`,
  domain,
  name: domain,
  content: `Base content for ${domain}`,
  version: 1,
  promptConfigs: [],
  ...overrides,
});

const makePromptWithAdapted = (domain: string, adaptedContent: string) =>
  makePrompt(domain, { promptConfigs: [{ adaptedContent, userContent: null }] });

const makePromptWithUser = (domain: string, userContent: string) =>
  makePrompt(domain, {
    promptConfigs: [{ adaptedContent: "adapted", userContent }],
  });

const defaultParsedResult = {
  grade: "B",
  score: null,
  summary: null,
  findings: [],
  severityCounts: null,
  coverage: null,
  comparisonCounts: null,
  // The proof of a complete report (ADR-47): it ends with the Coverage section.
  diagnostic: {
    openers: 0,
    imported: 0,
    exactDuplicates: 0,
    legacyCollapsed: 0,
    skippedPositive: 0,
    unimportedRefs: [],
    declaredTotal: null,
    zeroDeclared: false,
    endsWithCoverage: true,
  },
};

const staticFinding: StaticAnalyzerFinding = {
  analyzerId: "dependencies.readonly",
  analyzerVersion: "1",
  ruleId: "dependency-lockfile.missing",
  domain: AuditDomain.DEPENDENCIES,
  severity: FindingSeverity.HIGH,
  category: "Dependencies",
  title: "Dependencies are declared without a committed lockfile",
  description: "Static dependency analyzer found lockfile drift.",
  filePath: "package.json",
  lineNumber: 3,
  suggestion: "Commit the lockfile.",
  confidence: "high",
  evidence: ["package.json exists but no lockfile was found"],
  fingerprint: "static-fingerprint",
};

const staticReport: StaticAnalyzerReport = {
  findings: [staticFinding],
  diagnostics: [],
  results: [
    {
      analyzerId: "dependencies.readonly",
      analyzerVersion: "1",
      analyzerRunId: "sar-1",
      findings: [staticFinding],
      diagnostics: [],
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();

  readModel.mockResolvedValue(null);
  mockAuditRunFindUnique.mockResolvedValue({
    id: "run-1",
    branch: null,
    headSha: null,
    retryCount: 0,
    project: mockProject,
    results: [],
  });

  mockAcceptedRiskFindMany.mockResolvedValue([]);
  mockAuditRunUpdate.mockResolvedValue({});
  mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
  mockAuditResultCreate.mockResolvedValue({ id: "result-1" });
  mockAuditResultUpsert.mockResolvedValue({ id: "result-err" });
  mockAuditResultFindFirst.mockResolvedValue(null);
  mockAuditResultUpdate.mockResolvedValue({ id: "result-err" });
  mockAuditResultUpdateMany.mockResolvedValue({ count: 1 });
  mockAuditResultFindMany.mockResolvedValue([
    {
      id: "result-1",
      grade: null,
      gradeRefined: "A",
      markdownRaw: "# Report",
      findingsCompleteAt: new Date("2026-06-16T12:00:00Z"),
      createdAt: new Date("2026-06-16T12:00:00Z"),
      auditPrompt: { domain: "SECURITY" },
    },
  ]);
  mockFindingCreateMany.mockImplementation(async ({ data }: { data: unknown[] }) => ({ count: data.length }));
  mockFindingDeleteMany.mockResolvedValue({ count: 0 });
  mockFindingFindMany.mockResolvedValue([]);
  mockFindingUpdateMany.mockResolvedValue({ count: 0 });
  mockAuditResultDelete.mockResolvedValue({});
  mockBuildContext.mockResolvedValue("## context");
  mockSendPrompt.mockResolvedValue({
    content: "---\ngrade: B\n---\n# Report",
    tokensUsed: 1000,
    durationMs: 500,
    inputTokens: 900,
    outputTokens: 100,
    model: "claude-sonnet-4-20250514",
  });
  mockSendPromptViaCodexCli.mockResolvedValue({
    content: "---\ngrade: B\n---\n# Codex Report",
    tokensUsed: 0,
    durationMs: 500,
    inputTokens: 0,
    outputTokens: 0,
    model: "codex:gpt-5.4",
  });
  mockSendPromptViaSdk.mockResolvedValue({
    content: "---\ngrade: B\n---\n# SDK Report",
    tokensUsed: 1000,
    durationMs: 500,
    inputTokens: 900,
    outputTokens: 100,
    cacheReadInputTokens: 20,
    cacheCreationInputTokens: 10,
    model: "claude-sonnet-4-20250514",
    turnCount: 2,
    toolCalls: [],
    exhaustedMaxTurns: false,
  });
  mockParseAuditResult.mockReturnValue(defaultParsedResult);
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_api",
    backend: "claude_api",
    source: "auto",
  });
  mockResolveLocalPath.mockImplementation((p: { repoType: string; repoPath: string; id: string }) =>
    p.repoType !== "filesystem" ? `/var/repos/${p.id}` : p.repoPath
  );
  mockFetchLatest.mockResolvedValue(undefined);
  mockEnsureSafeClone.mockResolvedValue(undefined);
  mockGetCredentialForProject.mockResolvedValue({
    kind: "pat",
    token: "ghp_decrypted",
  });
  mockUserFindUnique.mockResolvedValue({ githubTokenEncrypted: "enc-token" });
  mockRunStaticAnalyzers.mockResolvedValue({
    findings: [],
    diagnostics: [],
    results: [],
  });
  mockRevparse.mockResolvedValue("sha-current");
  redisMock.get.mockResolvedValue(null);
  redisMock.set.mockResolvedValue("OK");
  mockRenderStaticAnalyzerEvidence.mockReturnValue("");
  mockFindingsForDomain.mockReturnValue([]);
  mockPersistStaticFindingsForResult.mockResolvedValue(0);
  mockDetectAuditPhases.mockResolvedValue({
    phases: [[AuditDomain.ARCHITECTURE]],
    detectedAt: new Date().toISOString(),
  });
  mockSendPromptViaCli.mockResolvedValue({
    content: "---\ngrade: B\n---\n# CLI Report",
    tokensUsed: 0,
    durationMs: 500,
    inputTokens: 0,
    outputTokens: 0,
    model: "claude-sonnet-5",
  });
  mockWatchRunCancellation.mockResolvedValue({
    signal: new AbortController().signal,
    stop: vi.fn(),
  });
  mockPriceOpenRouterCall.mockResolvedValue({ costUsd: 0.0123, pricingFallback: false });
});

// The usage a failed SDK attempt had already paid for.
const paidSdkPartial = {
  content: "",
  tokensUsed: 30,
  durationMs: 100,
  inputTokens: 20,
  outputTokens: 10,
  cacheReadInputTokens: 5,
  cacheCreationInputTokens: 2,
  model: "claude-sonnet-4-20250514",
  turnCount: 1,
  toolCalls: [],
  exhaustedMaxTurns: false,
};

const isFailedTransition = (call: unknown[]) =>
  (call[0] as { data?: { status?: string } })?.data?.status === "FAILED";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("runAudit", () => {
  it.each(["claude_cli", "claude_sdk"] as const)("does not enter PARSING after the final %s domain loses its project lock", async (engine) => {
    const controller = new AbortController();
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    mockProjectFindUnique.mockResolvedValueOnce({ config: { auditPhases: {
      phases: [[AuditDomain.ARCHITECTURE]], detectedAt: new Date().toISOString(),
    } } });
    mockResolveAuditBackend.mockResolvedValue({ engine, backend: engine, source: "database" });
    const call = engine === "claude_cli" ? mockSendPromptViaCli : mockSendPromptViaSdk;
    call.mockImplementationOnce(async () => {
      controller.abort(new Error("project backend lost"));
      throw controller.signal.reason;
    });

    await runAudit("run-1", { signal: controller.signal });

    expect(mockAuditRunUpdateMany.mock.calls.some(([arg]) => arg.data.status === "PARSING")).toBe(false);
    expect(mockAuditResultCreate).not.toHaveBeenCalled();
    expect(mockAuditRunUpdateMany.mock.calls.some(([arg]) => arg.data.gradingModel === "ceiling_v1")).toBe(false);
  });

  it("resumes PARSING from stored results without buying domains or touching the checkout", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1", status: "PARSING", branch: null, project: mockProject, results: [],
    });
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);

    await runAudit("run-1", { continueRun: true });

    expect(mockSendPrompt).not.toHaveBeenCalled();
    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(mockEnsureSafeClone).not.toHaveBeenCalled();
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ overallGradeRefined: "A", gradingModel: "ceiling_v1" }),
    }));
    expect(mockAuditRunUpdateMany.mock.calls.some(([arg]) => arg.data.status === "RUNNING")).toBe(false);
  });

  it("keeps the committed first domain when a lost last domain resumes", async () => {
    const controller = new AbortController();
    const config = { auditPhases: {
      phases: [[AuditDomain.ARCHITECTURE, AuditDomain.SECURITY]], detectedAt: new Date().toISOString(),
    } };
    const project = { ...mockProject, config };
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1", status: "RUNNING", branch: null, project, engine: "claude_cli", engineModel: "opus[1m]", results: [],
    });
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE"), makePrompt("SECURITY")]);
    mockResolveAuditBackend.mockResolvedValue({ engine: "claude_cli", backend: "claude_cli", source: "database" });
    mockSendPromptViaCli
      .mockResolvedValueOnce({ content: "# First domain", tokensUsed: 0, durationMs: 1, inputTokens: 0, outputTokens: 0, model: "claude-sonnet-5" })
      .mockImplementationOnce(async () => {
        controller.abort(new Error("backend lost during second domain"));
        throw controller.signal.reason;
      });

    await runAudit("run-1", { signal: controller.signal });
    expect(mockAuditResultCreate).toHaveBeenCalledOnce();
    const committed = mockAuditResultCreate.mock.calls[0][0].data;
    expect(committed.auditPromptId).toBe("prompt-ARCHITECTURE");
    expect(committed.gradeRefined).toBeTruthy();
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1", status: "RUNNING", branch: null, project, engine: "claude_cli", engineModel: "opus[1m]", results: [{
        id: "result-1", grade: committed.grade, gradeRefined: committed.gradeRefined,
        auditPrompt: { domain: "ARCHITECTURE" },
      }],
    });
    expect(mockSendPromptViaCli.mock.calls[0][3]?.model).toBe("opus[1m]");
    readModel.mockResolvedValue({ value: "new-setting" });
    mockSendPromptViaCli.mockClear();
    mockAuditResultCreate.mockClear();

    await runAudit("run-1", { continueRun: true, signal: new AbortController().signal });

    expect(mockSendPromptViaCli).toHaveBeenCalledOnce();
    expect(mockSendPromptViaCli.mock.calls[0][3]?.model).toBe("opus[1m]");
    expect(readModel).not.toHaveBeenCalled();
    expect(mockAuditResultCreate).toHaveBeenCalledOnce();
    expect(mockAuditResultCreate.mock.calls[0][0].data.auditPromptId).toBe("prompt-SECURITY");
    expect(mockAuditResultUpdate).not.toHaveBeenCalled();
    expect(mockAuditResultUpdateMany).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
  });

  it("updates run status to RUNNING at start (conditional update guards against cancel race)", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);

    await runAudit("run-1");

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-1" }),
        data: expect.objectContaining({ status: "RUNNING" }),
      })
    );
  });

  it("sets currentPhase for each phase", async () => {
    // Only ARCHITECTURE prompt — phase 1
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);

    await runAudit("run-1");

    const phaseCalls = mockAuditRunUpdate.mock.calls.filter((c) =>
      "currentPhase" in c[0].data
    );
    expect(phaseCalls.length).toBeGreaterThan(0);
    expect(phaseCalls[0][0].data.currentPhase).toBe(1);
  });

  it("passes usage context into phase detection on first run", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);

    await runAudit("run-1");

    expect(mockDetectAuditPhases).toHaveBeenCalledWith("project-1", "/repo", {
      userId: "user-1",
      auditRunId: "run-1",
      engine: "claude_api",
      engineModel: null,
      keySource: "managed",
      signal: expect.any(AbortSignal),
    });
  });

  it("runs phase detection on the run's engine, model and key source", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: null,
      headSha: null,
      retryCount: 0,
      engine: "codex_cli",
      engineModel: null,
      keySource: "managed",
      project: mockProject,
      results: [],
    });
    mockResolveAuditBackend.mockResolvedValue({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "database",
    });

    await runAudit("run-1");

    expect(mockResolveAuditBackend).toHaveBeenCalledWith("codex_cli", expect.anything());
    expect(mockDetectAuditPhases).toHaveBeenCalledTimes(1);
    expect(mockDetectAuditPhases.mock.calls[0][2]).toMatchObject({
      userId: "user-1",
      auditRunId: "run-1",
      engine: "codex_cli",
      engineModel: "@default",
      keySource: "managed",
    });
    expect(mockAuditRunUpdate).toHaveBeenCalledWith({
      where: { id: "run-1" }, data: expect.objectContaining({ engineModel: "@default" }),
    });
  });

  it("uses userContent when present (highest priority)", async () => {
    mockAuditPromptFindMany.mockResolvedValue([
      makePromptWithUser("ARCHITECTURE", "## My custom prompt"),
    ]);

    await runAudit("run-1");

    const userMessage: string = mockSendPrompt.mock.calls[0][1] as string;
    expect(userMessage).toContain("## My custom prompt");
    expect(userMessage).not.toContain("adapted");
  });

  it.each(["  ", "## Prompt", "## Audit Conduct Rules\n\nCheck session expiry.", prepareAuditPromptContent("", AuditDomain.ARCHITECTURE)])(
    "falls back to the adapted prompt for an empty legacy override (%#)", async (userContent) => {
      mockAuditPromptFindMany.mockResolvedValue([makePromptWithUser("ARCHITECTURE", userContent)]);
      await runAudit("run-1");
      expect(mockSendPrompt.mock.calls[0][1]).toContain("adapted");
    }
  );

  it("uses the run engine when resolving backend", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      engine: "codex_cli",
      branch: null,
      project: mockProject,
      results: [],
    });
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "database",
    });

    await runAudit("run-1");

    expect(mockResolveAuditBackend).toHaveBeenCalledWith("codex_cli", {
      allowMissingApiKey: false,
    });
  });

  it("dispatches audit domains to Codex CLI without building inline context", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      engine: "codex_cli",
      branch: null,
      project: mockProject,
      results: [],
    });
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "codex_cli",
      backend: "codex_cli",
      source: "database",
    });

    await runAudit("run-1");

    expect(mockSendPromptViaCodexCli).toHaveBeenCalledOnce();
    expect(mockSendPrompt).not.toHaveBeenCalled();
    expect(mockBuildContext).not.toHaveBeenCalled();
    // codex_cli records api_usage with cost=0 (no OpenAI pricing in pricing.ts,
    // and codex is paid via OpenAI subscription directly).
    expect(mockApiUsageCreate).toHaveBeenCalledOnce();
    const usageRow = mockApiUsageCreate.mock.calls[0][0].data;
    expect(usageRow.costUsd.toString()).toBe("0");
    const call = mockSendPromptViaCodexCli.mock.calls[0];
    expect(call[1]).toContain("Explore the codebase to perform your audit");
    expect(call[2]).toBe("/repo");
  });

  it("records a claude_cli domain at $0 even when the CLI reports a cost", async () => {
    // The CLI's total_cost_usd is what the call would cost on the API. The
    // subscription does not bill it, so it must not reach the spend ledger:
    // the 30-day cap and the budget card sum costUsd.
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "auto",
    });
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    mockSendPromptViaCli.mockResolvedValueOnce({
      content: "---\ngrade: B\n---\n# CLI Report",
      tokensUsed: 51_000,
      durationMs: 10,
      inputTokens: 45_000,
      outputTokens: 6_000,
      costUsd: 2.67,
      model: "claude-sonnet-5",
    });

    await runAudit("run-1");

    expect(mockApiUsageCreate).toHaveBeenCalledOnce();
    const usageRow = mockApiUsageCreate.mock.calls[0][0].data;
    expect(usageRow.kind).toBe("AUDIT");
    expect(usageRow.costUsd.toString()).toBe("0");
    // The tokens stay on the row: they are the usage the subscription spent.
    expect(usageRow.inputTokens).toBe(45_000);
    expect(usageRow.outputTokens).toBe(6_000);
    // The CLI figure stays as information, outside the summed column.
    expect(usageRow.metadata).toEqual({ equivalentCostUsd: 2.67 });
  });

  it("flags an OpenRouter domain priced at the conservative fallback on its usage row", async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error("no network in unit tests"));
    vi.stubGlobal("fetch", fetchSpy);
    // The per-phase cap check prices the run's model, so it must be a listed one.
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: null,
      headSha: null,
      retryCount: 0,
      engineModel: "xiaomi/mimo-v2.5-pro",
      project: mockProject,
      results: [],
    });
    mockResolveAuditBackend.mockResolvedValue({
      engine: "openrouter",
      backend: "openrouter",
      source: "database",
    });
    // The per-phase cap check prices the run's model from the cache, so the
    // test never fetches the live OpenRouter list.
    redisMock.get.mockResolvedValue(
      JSON.stringify({
        "xiaomi/mimo-v2.5-pro": { promptPerToken: "0.000001", completionPerToken: "0.000004" },
      })
    );
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    // The client found no OpenRouter price for the billed model after the call.
    mockSendPromptViaOpenRouter.mockResolvedValueOnce({
      content: "---\ngrade: B\n---\n# OpenRouter Report",
      tokensUsed: 1_100,
      durationMs: 5,
      inputTokens: 1_000,
      outputTokens: 100,
      model: "vendor/unknown-model",
      costUsd: 0.0225,
      pricingFallback: true,
    });

    await runAudit("run-1");

    expect(mockApiUsageCreate).toHaveBeenCalledOnce();
    const usageRow = mockApiUsageCreate.mock.calls[0][0].data;
    expect(usageRow.kind).toBe("AUDIT");
    expect(usageRow.costUsd.toString()).toBe("0.0225");
    expect(usageRow.metadata).toEqual({ pricingFallback: true });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("falls back to adaptedContent when userContent is null", async () => {
    mockAuditPromptFindMany.mockResolvedValue([
      makePromptWithAdapted("ARCHITECTURE", "## Adapted audit prompt"),
    ]);

    await runAudit("run-1");

    const userMessage: string = mockSendPrompt.mock.calls[0][1] as string;
    expect(userMessage).toContain("## Adapted audit prompt");
  });

  it("falls back to base content when no config exists", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);

    await runAudit("run-1");

    const userMessage: string = mockSendPrompt.mock.calls[0][1] as string;
    expect(userMessage).toContain("Base content for ARCHITECTURE");
  });

  it("stores findingRef on created findings", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockParseAuditResult.mockReturnValue({
      ...defaultParsedResult,
      findings: [
        {
          severity: "HIGH",
          category: "Auth",
          title: "Weak token",
          description: "Desc",
          filePath: "auth.ts",
          lineNumber: 42,
          codeSnippet: null,
          suggestion: "Fix it",
          findingRef: "H-01",
        },
      ],
    });

    await runAudit("run-1");

    const createManyCall = mockFindingCreateMany.mock.calls[0][0];
    expect(createManyCall.data[0].findingRef).toBe("H-01");
  });

  it("persists canonical grade, effort, and summary at parse time", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockParseAuditResult.mockReturnValue({
      ...defaultParsedResult,
      summary: "Main risk is auth bypass via missing ownership checks.",
      findings: [
        {
          severity: "CRITICAL",
          category: "Auth",
          title: "Broken access control",
          description: "Desc",
          filePath: "auth.ts",
          lineNumber: 42,
          codeSnippet: null,
          suggestion: "Fix it",
          findingRef: "C-01",
        },
      ],
    });

    await runAudit("run-1");

    expect(mockAuditResultCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          grade: null,
          score: null,
          summary: "Main risk is auth bypass via missing ownership checks.",
          gradeRefined: "E",
          cleanupEffort: "S",
          refinedSeverityCounts: {
            CRITICAL: 1,
            HIGH: 0,
            MEDIUM: 0,
            LOW: 0,
            INFO: 0,
          },
        }),
      })
    );
  });

  it("refreshes audit run heartbeat while a prompt is in flight", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);

    let resolvePrompt:
      | ((value: Awaited<ReturnType<typeof sendPrompt>>) => void)
      | null = null;
    let heartbeatCallback: (() => void) | null = null;

    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation((callback: Parameters<typeof setInterval>[0]) => {
        heartbeatCallback = callback as () => void;
        return 1 as unknown as ReturnType<typeof setInterval>;
      });
    const clearIntervalSpy = vi
      .spyOn(globalThis, "clearInterval")
      .mockImplementation(() => undefined);

    mockSendPrompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePrompt = resolve;
        })
    );

    try {
      const runPromise = runAudit("run-1");

      await vi.waitFor(() => {
        expect(mockSendPrompt).toHaveBeenCalledOnce();
      });

      const heartbeatCallsBefore = mockAuditRunUpdateMany.mock.calls.filter(
        (call) => "updatedAt" in call[0].data
      ).length;

      expect(heartbeatCallback).not.toBeNull();
      heartbeatCallback?.();
      await Promise.resolve();

      const heartbeatCallsAfter = mockAuditRunUpdateMany.mock.calls.filter(
        (call) => "updatedAt" in call[0].data
      ).length;
      expect(heartbeatCallsAfter).toBe(heartbeatCallsBefore + 1);

      expect(resolvePrompt).not.toBeNull();
      resolvePrompt?.({
        content: "---\ngrade: B\n---\n# Report",
        tokensUsed: 1000,
        durationMs: 500,
        inputTokens: 900,
        outputTokens: 100,
        model: "claude-sonnet-4-20250514",
      });

      await runPromise;
      expect(clearIntervalSpy).toHaveBeenCalledWith(1);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });

  it("adds static analyzer evidence to prompts and persists domain static findings", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("DEPENDENCIES")]);
    mockRunStaticAnalyzers.mockResolvedValue(staticReport);
    mockRenderStaticAnalyzerEvidence.mockReturnValue(
      "## Static Analyzer Evidence\nDependencies are declared without a committed lockfile."
    );
    mockFindingsForDomain.mockReturnValue([staticFinding]);

    await runAudit("run-1");

    expect(mockRunStaticAnalyzers).toHaveBeenCalledWith({
      repoPath: "/repo",
      auditRunId: "run-1",
      projectId: "project-1",
      branch: "main",
    });
    expect(mockRenderStaticAnalyzerEvidence).toHaveBeenCalledWith(
      staticReport,
      "DEPENDENCIES"
    );
    expect(mockSendPrompt.mock.calls[0][1]).toContain(
      "## Static Analyzer Evidence"
    );
    expect(mockPersistStaticFindingsForResult).toHaveBeenCalledWith(
      "result-1",
      [expect.objectContaining({ fingerprint: staticFinding.fingerprint, analyzerRunId: "sar-1" })],
      transactionClient
    );
  });

  it("reuses a single ContextSession across all domains on the claude_api path", async () => {
    // Two domains in one phase. The context walk + git checkout must be
    // memoized per RUN (one ContextSession), not per domain — otherwise a
    // 16-domain claude_api run re-walks the repo and re-checks-out 16 times.
    mockDetectAuditPhases.mockResolvedValue({
      phases: [[AuditDomain.ARCHITECTURE, AuditDomain.SECURITY]],
      detectedAt: new Date().toISOString(),
    });
    mockAuditPromptFindMany.mockResolvedValue([
      makePrompt("ARCHITECTURE"),
      makePrompt("SECURITY"),
    ]);

    await runAudit("run-1");

    // One session for the whole run, not one per domain.
    expect(createContextSession).toHaveBeenCalledTimes(1);

    // Every buildContext call shares that single session instance.
    const sessionInstance = vi.mocked(createContextSession).mock.results[0]!.value;
    expect(mockBuildContext).toHaveBeenCalledTimes(2);
    for (const call of mockBuildContext.mock.calls) {
      expect(call[3]).toMatchObject({ session: sessionInstance });
    }
  });

  it("does not store audit-run comparisonCounts on auditResult", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    mockParseAuditResult.mockReturnValue({
      ...defaultParsedResult,
      comparisonCounts: { RESOLVED: 2, STILL_OPEN: 3, NEW: 1, REGRESSION: 0 },
    });

    await runAudit("run-1");

    const createCall = mockAuditResultCreate.mock.calls[0][0];
    expect(createCall.data).not.toHaveProperty("comparisonCounts");
  });

  it("continues phase when one domain fails", async () => {
    mockAuditPromptFindMany.mockResolvedValue([
      makePrompt("SECURITY"),
      makePrompt("CODE_QUALITY"),
    ]);
    mockSendPrompt
      .mockRejectedValueOnce(new Error("Timeout"))
      .mockResolvedValueOnce({
        content: "---\ngrade: A\n---",
        tokensUsed: 500,
        durationMs: 200,
        inputTokens: 450,
        outputTokens: 50,
        model: "claude-sonnet-4-20250514",
      });

    await runAudit("run-1");

    // Both domains attempted: 1 failed (placeholder result created:
    // no live result existed, so the failure path creates rather than updates),
    // 1 succeeded → two creates total.
    expect(mockAuditResultCreate).toHaveBeenCalledTimes(2);
    expect(mockAuditResultCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          auditRunId: "run-1",
          auditPromptId: "prompt-SECURITY",
          markdownRaw: expect.stringContaining("Audit Failed"),
        }),
      })
    );
  });

  it("persists static findings on a failed domain placeholder", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("DEPENDENCIES")]);
    mockRunStaticAnalyzers.mockResolvedValue(staticReport);
    mockFindingsForDomain.mockReturnValue([staticFinding]);
    mockSendPrompt.mockRejectedValueOnce(new Error("Timeout"));

    await runAudit("run-1");

    expect(mockAuditResultCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          auditRunId: "run-1",
          auditPromptId: "prompt-DEPENDENCIES",
          markdownRaw: expect.stringContaining("Audit Failed"),
        }),
      })
    );
    expect(mockPersistStaticFindingsForResult).toHaveBeenCalledWith(
      "result-1",
      [expect.objectContaining({ fingerprint: staticFinding.fingerprint, analyzerRunId: "sar-1" })]
    );
  });

  it("updates the live result into an error placeholder when a downstream write fails after result insert", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockParseAuditResult.mockReturnValue({
      ...defaultParsedResult,
      findings: [
        {
          severity: "HIGH",
          category: "Auth",
          title: "Weak token",
          description: "Desc",
          filePath: "auth.ts",
          lineNumber: 42,
          codeSnippet: null,
          suggestion: "Fix it",
          findingRef: "H-01",
        },
      ],
    });
    mockFindingCreateMany.mockRejectedValueOnce(new Error("finding insert failed"));
    // A live result from an earlier attempt exists after the new write rolls back.
    mockAuditResultFindFirst.mockResolvedValue({ id: "result-1" });

    await runAudit("run-1");

    expect(mockAuditResultCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          auditRunId: "run-1",
          auditPromptId: "prompt-SECURITY",
        }),
      })
    );
    // Prior findings are soft-deleted (updateMany + deletedAt), not hard-deleted.
    expect(mockFindingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          auditResult: {
            auditRunId: "run-1",
            auditPromptId: "prompt-SECURITY",
          },
          deletedAt: null,
        }),
        data: { deletedAt: expect.any(Date) },
      })
    );
    expect(mockAuditResultUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "result-1" },
        data: expect.objectContaining({
          markdownRaw: expect.stringContaining("Audit Failed"),
        }),
      })
    );
  });

  it("clears findings completeness and stale refined grade fields on the live error placeholder", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockParseAuditResult.mockReturnValue({
      ...defaultParsedResult,
      findings: [
        {
          severity: "HIGH",
          category: "Auth",
          title: "Weak token",
          description: "Desc",
          filePath: "auth.ts",
          lineNumber: 42,
          codeSnippet: null,
          suggestion: "Fix it",
          findingRef: "H-01",
        },
      ],
    });
    mockFindingCreateMany.mockRejectedValueOnce(
      new Error("finding insert failed")
    );
    // The failure path uses the existing live result for the placeholder.
    mockAuditResultFindFirst.mockResolvedValue({ id: "result-1" });

    await runAudit("run-1");

    // The create wrote a non-null gradeRefined from the parsed HIGH finding...
    expect(mockAuditResultCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ gradeRefined: expect.any(String) }),
      })
    );

    // The live result must be treated as incomplete after its findings are retired.
    const updateArg = mockAuditResultUpdate.mock.calls.at(-1)?.[0] as {
      data: Record<string, unknown>;
    };
    expect(updateArg.data.grade).toBeNull();
    expect(updateArg.data.score).toBeNull();
    expect(updateArg.data.findingsCompleteAt).toBeNull();
    expect(updateArg.data.gradeRefined).toBeNull();
    expect(updateArg.data.cleanupEffort).toBeNull();
    expect(updateArg.data.refinedSeverityCounts).toBe(Prisma.DbNull);
  });

  it("fails a domain that stopped at the turn limit and keeps its usage as lost work", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "database",
    });
    mockSendPromptViaSdk.mockResolvedValueOnce({
      content: "---\ngrade: C\n---",
      tokensUsed: 100,
      durationMs: 1000,
      inputTokens: 80,
      outputTokens: 20,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 10,
      model: "claude-sonnet-4-20250514",
      turnCount: 60,
      toolCalls: [],
      exhaustedMaxTurns: true,
      completion: { state: "interrupted", reason: "max_turns" },
    });

    await runAudit("run-1");

    // The cut text is not parsed, and the SDK engine starts no second attempt.
    expect(mockParseAuditResult).not.toHaveBeenCalled();
    expect(mockSendPromptViaSdk).toHaveBeenCalledOnce();
    expect(mockFindingCreateMany).not.toHaveBeenCalled();

    // The only result row is the failure placeholder.
    expect(mockAuditResultCreate).toHaveBeenCalledOnce();
    const placeholder = mockAuditResultCreate.mock.calls[0][0].data;
    expect(placeholder.markdownRaw).toBe(
      "# ARCHITECTURE Audit Failed\n\nError: The engine stopped before it finished the report. Nothing from this answer was saved."
    );
    expect(placeholder.gradeRefined ?? null).toBeNull();

    expect(mockApiUsageCreate).toHaveBeenCalledOnce();
    expect(mockApiUsageCreate.mock.calls[0][0].data).toMatchObject({
      inputTokens: 80,
      outputTokens: 20,
      metadata: { lostWork: true, reason: "integrity:answer_interrupted", domain: "ARCHITECTURE" },
    });
  });

  it("persists the turn and cache telemetry of an SDK domain", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "database",
    });
    mockSendPromptViaSdk.mockResolvedValueOnce({
      content: "---\ngrade: C\n---",
      tokensUsed: 100,
      durationMs: 1000,
      inputTokens: 80,
      outputTokens: 20,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 10,
      model: "claude-sonnet-4-20250514",
      turnCount: 12,
      toolCalls: [],
      exhaustedMaxTurns: false,
    });

    await runAudit("run-1");

    expect(mockAuditResultCreate.mock.calls[0][0].data).toMatchObject({
      turnCount: 12,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 10,
      exhaustedMaxTurns: false,
    });
  });

  describe("graph store path for the tool loops", () => {
    afterEach(() => {
      graphEnv.indexingEnabled = false;
      mockEnsureGraphFresh.mockResolvedValue({ status: "no-graph" });
    });

    function useOpenRouterRun() {
      // The pre-flight cap check runs before the mocked client. Give it a
      // cached price so graph tests never depend on the live model list.
      redisMock.get.mockResolvedValue(
        JSON.stringify({
          "xiaomi/mimo-v2.5-pro": { promptPerToken: "0.000001", completionPerToken: "0.000004" },
        })
      );
      mockAuditRunFindUnique.mockResolvedValue({
        id: "run-1",
        branch: null,
        headSha: null,
        retryCount: 0,
        engineModel: "xiaomi/mimo-v2.5-pro",
        project: mockProject,
        results: [],
      });
      mockResolveAuditBackend.mockResolvedValue({
        engine: "openrouter",
        backend: "openrouter",
        source: "database",
      });
      mockSendPromptViaOpenRouter.mockResolvedValue({
        content: "---\ngrade: B\n---\n# OpenRouter Report",
        tokensUsed: 10,
        durationMs: 5,
        inputTokens: 8,
        outputTokens: 2,
        model: "xiaomi/mimo-v2.5-pro",
        costUsd: 0,
      });
    }

    function useSdkRun() {
      mockResolveAuditBackend.mockResolvedValue({
        engine: "claude_sdk",
        backend: "claude_sdk",
        source: "database",
      });
    }

    it.each(["fresh", "indexed"] as const)(
      "gives the SDK loop the project's graph store path when the graph is %s",
      async (status) => {
        mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
        useSdkRun();
        graphEnv.indexingEnabled = true;
        mockEnsureGraphFresh.mockResolvedValue({ status });

        await runAudit("run-1");

        expect(mockGetGraphStoreDbPath).toHaveBeenCalledWith("project-1");
        expect(mockSendPromptViaSdk).toHaveBeenCalledWith(
          expect.any(String),
          expect.anything(),
          "/repo",
          expect.objectContaining({ graphDbPath: "/clones/graphs/project-1/graph.sqlite" })
        );
      }
    );

    it.each(["fresh", "indexed"] as const)(
      "gives the OpenRouter loop the project's graph store path when the graph is %s",
      async (status) => {
        mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
        useOpenRouterRun();
        graphEnv.indexingEnabled = true;
        mockEnsureGraphFresh.mockResolvedValue({ status });

        await runAudit("run-1");

        expect(mockSendPromptViaOpenRouter).toHaveBeenCalledWith(
          expect.any(String),
          expect.any(String),
          "/repo",
          expect.objectContaining({ graphDbPath: "/clones/graphs/project-1/graph.sqlite" })
        );
      }
    );

    // A store left on disk by an earlier index must not reach query_graph when
    // this run has no graph: skipped (size cap, admin skip), none, or indexing off.
    it.each([
      { label: "the graph is skipped", indexing: true, status: "skipped" },
      { label: "the project has no graph", indexing: true, status: "no-graph" },
      { label: "graph indexing is off", indexing: false, status: "fresh" },
    ])("gives both tool loops no graph store when $label", async ({ indexing, status }) => {
      graphEnv.indexingEnabled = indexing;
      mockEnsureGraphFresh.mockResolvedValue({ status });

      mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
      useSdkRun();
      await runAudit("run-1");
      expect(mockSendPromptViaSdk).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        "/repo",
        expect.objectContaining({ graphDbPath: null })
      );

      mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
      useOpenRouterRun();
      await runAudit("run-1");
      expect(mockSendPromptViaOpenRouter).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        "/repo",
        expect.objectContaining({ graphDbPath: null })
      );
    });
  });

  it("records partial SDK usage as lost work when all attempts fail", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "database",
    });
    mockSendPromptViaSdk.mockRejectedValue(
      new SdkLoopError("fatal SDK failure", {
        content: "",
        tokensUsed: 30,
        durationMs: 100,
        inputTokens: 20,
        outputTokens: 10,
        cacheReadInputTokens: 5,
        cacheCreationInputTokens: 2,
        model: "claude-sonnet-4-20250514",
        turnCount: 1,
        toolCalls: [],
        exhaustedMaxTurns: false,
      })
    );

    await runAudit("run-1");

    // SDK failed before any result insert, so the placeholder is created.
    expect(mockAuditResultCreate).toHaveBeenCalled();
    expect(mockApiUsageCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          auditResultId: undefined,
          inputTokens: 20,
          outputTokens: 10,
          cacheReadTokens: 5,
          cacheCreationTokens: 2,
          metadata: {
            lostWork: true,
            trigger: "runner_retry",
            retryAttempt: 1,
            reason: "other",
            domain: "ARCHITECTURE",
          },
        }),
      })
    );
  });

  it("records lost work on a retry failure before a later retry succeeds", async () => {
    vi.useFakeTimers();
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "database",
    });
    mockSendPromptViaSdk
      .mockRejectedValueOnce(
        new SdkLoopError("Claude CLI timeout after 180000ms", {
          content: "",
          tokensUsed: 30,
          durationMs: 100,
          inputTokens: 20,
          outputTokens: 10,
          cacheReadInputTokens: 5,
          cacheCreationInputTokens: 2,
          model: "claude-sonnet-4-20250514",
          turnCount: 1,
          toolCalls: [],
          exhaustedMaxTurns: false,
        })
      )
      .mockResolvedValueOnce({
        content: "---\ngrade: B\n---\n# SDK Report",
        tokensUsed: 100,
        durationMs: 200,
        inputTokens: 80,
        outputTokens: 20,
        cacheReadInputTokens: 10,
        cacheCreationInputTokens: 0,
        model: "claude-sonnet-4-20250514",
        turnCount: 2,
        toolCalls: [],
        exhaustedMaxTurns: false,
      });

    const runPromise = runAudit("run-1");
    await vi.advanceTimersByTimeAsync(5_000);
    await runPromise;

    expect(mockApiUsageCreate).toHaveBeenCalledTimes(2);
    expect(mockApiUsageCreate.mock.calls[0][0].data).toMatchObject({
      auditResultId: undefined,
      metadata: {
        lostWork: true,
        trigger: "runner_retry",
        retryAttempt: 1,
        reason: "timeout",
        domain: "ARCHITECTURE",
      },
    });
    expect(mockApiUsageCreate.mock.calls[1][0].data.metadata).toBeUndefined();
    // The domain succeeded, so the failure-only update branch never fires.
    expect(mockAuditResultUpdate).not.toHaveBeenCalled();
  });

  describe("an OpenRouter attempt that fails after paid tokens", () => {
    const paidOpenRouterPartial = {
      content: "",
      tokensUsed: 1_100,
      inputTokens: 1_000,
      outputTokens: 100,
      model: "xiaomi/mimo-v2.5-pro",
      durationMs: 100,
      turnCount: 1,
      toolCalls: [],
      exhaustedMaxTurns: false,
    };

    beforeEach(() => {
      mockAuditRunFindUnique.mockResolvedValue({
        id: "run-1",
        branch: null,
        headSha: null,
        retryCount: 0,
        engineModel: "xiaomi/mimo-v2.5-pro",
        project: mockProject,
        results: [],
      });
      mockResolveAuditBackend.mockResolvedValue({
        engine: "openrouter",
        backend: "openrouter",
        source: "database",
      });
      // The per-phase cap check prices the run's model from the cache, so no
      // case fetches the live OpenRouter list.
      redisMock.get.mockResolvedValue(
        JSON.stringify({
          "xiaomi/mimo-v2.5-pro": { promptPerToken: "0.000001", completionPerToken: "0.000004" },
        })
      );
      mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    });

    it("records the partial tokens as one lost-work row at the OpenRouter price", async () => {
      // The first attempt pays for a turn and fails; the second one succeeds.
      mockSendPromptViaOpenRouter
        .mockRejectedValueOnce(
          new OpenRouterLoopError("OpenRouter returned no choices", paidOpenRouterPartial)
        )
        .mockResolvedValueOnce({
          content: "---\ngrade: B\n---\n# OpenRouter Report",
          tokensUsed: 2_200,
          durationMs: 5,
          inputTokens: 2_000,
          outputTokens: 200,
          model: "xiaomi/mimo-v2.5-pro",
          costUsd: 0.0044,
        });

      await runAudit("run-1");

      expect(mockPriceOpenRouterCall).toHaveBeenCalledExactlyOnceWith(
        "xiaomi/mimo-v2.5-pro",
        1_000,
        100
      );
      // The lost-work row, then the success row of the second attempt.
      expect(mockApiUsageCreate).toHaveBeenCalledTimes(2);
      expect(mockApiUsageCreate.mock.calls[1][0].data).toMatchObject({
        inputTokens: 2_000,
        outputTokens: 200,
        metadata: undefined,
      });
      const row = mockApiUsageCreate.mock.calls[0][0].data;
      expect(row).toMatchObject({
        kind: "AUDIT",
        model: "xiaomi/mimo-v2.5-pro",
        inputTokens: 1_000,
        outputTokens: 100,
        auditResultId: undefined,
        metadata: {
          lostWork: true,
          trigger: "runner_retry",
          retryAttempt: 1,
          reason: "other",
          domain: "ARCHITECTURE",
        },
      });
      expect(row.costUsd.toString()).toBe("0.0123");
    });

    it("gives each paid attempt its own row", async () => {
      vi.useFakeTimers();
      mockSendPromptViaOpenRouter.mockRejectedValue(
        new OpenRouterLoopError("OpenRouter global timeout after 600000ms", paidOpenRouterPartial)
      );

      const runPromise = runAudit("run-1");
      await vi.advanceTimersByTimeAsync(5_000);
      await runPromise;

      expect(mockSendPromptViaOpenRouter).toHaveBeenCalledTimes(2);
      expect(mockApiUsageCreate).toHaveBeenCalledTimes(2);
      expect(
        mockApiUsageCreate.mock.calls.map((call) => call[0].data.metadata.retryAttempt)
      ).toEqual([1, 2]);
    });
  });

  it("tags in-progress continueRun work as lost work before soft-deleting results", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: null,
      retryCount: 2,
      project: mockProject,
      results: [
        {
          id: "result-in-progress",
          grade: null,
          auditPrompt: { domain: "SECURITY" },
        },
        {
          id: "result-complete",
          grade: "B",
          auditPrompt: { domain: "ARCHITECTURE" },
        },
      ],
    });
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockApiUsageAggregate.mockResolvedValue({
      _sum: {
        costUsd: { toString: () => "1.25" },
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 5,
        cacheCreationTokens: 0,
      },
    });

    // A claude_cli row already holds the CLI figure in metadata; the
    // lost-work tag must merge into it, not replace it.
    mockApiUsageFindMany.mockResolvedValueOnce([
      { id: "usage-cli", metadata: { equivalentCostUsd: 2.67 } },
      { id: "usage-api", metadata: null },
    ]);

    await runAudit("run-1", { continueRun: true });

    expect(mockApiUsageFindMany).toHaveBeenCalledWith({
      where: { auditResultId: "result-in-progress" },
      select: { id: true, metadata: true },
    });
    expect(mockApiUsageUpdate).toHaveBeenCalledWith({
      where: { id: "usage-cli" },
      data: {
        metadata: {
          equivalentCostUsd: 2.67,
          lostWork: true,
          trigger: "watchdog_requeue",
          domain: "SECURITY",
        },
      },
    });
    expect(mockApiUsageUpdate).toHaveBeenCalledWith({
      where: { id: "usage-api" },
      data: {
        metadata: {
          lostWork: true,
          trigger: "watchdog_requeue",
          domain: "SECURITY",
        },
      },
    });
    // Soft-delete (updateMany + deletedAt), not hard-delete.
    expect(mockAuditResultUpdateMany).toHaveBeenCalledWith({
      where: { id: "result-in-progress", deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    expect(mockAuditResultUpdateMany).not.toHaveBeenCalledWith({
      where: { id: "result-complete", deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
  });

  it("treats a new-format success (grade:null, gradeRefined set) as complete on continueRun", async () => {
    // New-format runs store grade:null + canonical grade in gradeRefined. The
    // continue gate must not mistake these for failed/unparsed and delete them.
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: null,
      retryCount: 1,
      project: mockProject,
      results: [
        {
          id: "result-newformat",
          grade: null,
          gradeRefined: "B",
          auditPrompt: { domain: "SECURITY" },
        },
      ],
    });
    mockAuditPromptFindMany.mockResolvedValue([]);

    await runAudit("run-1", { continueRun: true });

    expect(mockAuditResultUpdateMany).not.toHaveBeenCalled();
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
    expect(mockApiUsageUpdate).not.toHaveBeenCalled();
  });

  it("treats worst grade E as a completed new-format domain on continueRun", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: null,
      retryCount: 1,
      project: mockProject,
      results: [
        {
          id: "result-grade-e",
          grade: null,
          gradeRefined: "E",
          auditPrompt: { domain: "SECURITY" },
        },
      ],
    });
    mockAuditPromptFindMany.mockResolvedValue([]);

    await runAudit("run-1", { continueRun: true });

    expect(mockAuditResultUpdateMany).not.toHaveBeenCalled();
  });

  it("treats a legacy result (grade:'B', gradeRefined:null) as complete on continueRun", async () => {
    // Legacy rows predate gradeRefined: the `?? grade` fallback must keep them
    // counted as complete so a continue/requeue does not delete old findings.
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: null,
      retryCount: 1,
      project: mockProject,
      results: [
        {
          id: "result-legacy",
          grade: "B",
          gradeRefined: null,
          auditPrompt: { domain: "SECURITY" },
        },
      ],
    });
    mockAuditPromptFindMany.mockResolvedValue([]);

    await runAudit("run-1", { continueRun: true });

    expect(mockAuditResultUpdateMany).not.toHaveBeenCalled();
    expect(mockApiUsageUpdate).not.toHaveBeenCalled();
  });

  it("still deletes a failed/unparsed result (grade:null, gradeRefined:null) on continueRun", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: null,
      retryCount: 1,
      project: mockProject,
      results: [
        {
          id: "result-failed",
          grade: null,
          gradeRefined: null,
          auditPrompt: { domain: "SECURITY" },
        },
      ],
    });
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);

    await runAudit("run-1", { continueRun: true });

    // Soft-delete the failed/unparsed result instead of hard-deleting.
    expect(mockAuditResultUpdateMany).toHaveBeenCalledWith({
      where: { id: "result-failed", deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
  });

  it("skips fetch and reuses cached static analyzer report when continueRun resumes the same SHA", async () => {
    const cachedReport = {
      findings: [],
      diagnostics: ["cached"],
      results: [],
    };
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: "main",
      headSha: "sha-current",
      retryCount: 1,
      project: mockGithubProject,
      results: [],
    });
    redisMock.get.mockResolvedValue(
      JSON.stringify({ headSha: "sha-current", report: cachedReport })
    );
    mockAuditPromptFindMany.mockResolvedValue([]);

    await runAudit("run-1", { continueRun: true });

    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(mockRunStaticAnalyzers).not.toHaveBeenCalled();
  });

  it("does not reuse static analyzer cache for filesystem continueRun on the same SHA", async () => {
    const cachedReport = {
      findings: [],
      diagnostics: ["cached"],
      results: [],
    };
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: "main",
      headSha: "sha-current",
      retryCount: 1,
      project: mockProject,
      results: [],
    });
    redisMock.get.mockResolvedValue(
      JSON.stringify({ headSha: "sha-current", report: cachedReport })
    );
    mockAuditPromptFindMany.mockResolvedValue([]);

    await runAudit("run-1", { continueRun: true });

    expect(mockFetchLatest).not.toHaveBeenCalled();
    expect(mockRunStaticAnalyzers).toHaveBeenCalledTimes(1);
  });

  it("reruns fetch and analyzers on continueRun when the SHA changed", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: "main",
      headSha: "sha-previous",
      retryCount: 1,
      project: mockGithubProject,
      results: [],
    });
    mockAuditPromptFindMany.mockResolvedValue([]);

    await runAudit("run-1", { continueRun: true });

    expect(mockFetchLatest).toHaveBeenCalled();
    expect(mockRunStaticAnalyzers).toHaveBeenCalledTimes(1);
  });

  it("reruns fetch and analyzers on continueRun when headSha is missing", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: "main",
      headSha: null,
      retryCount: 1,
      project: mockGithubProject,
      results: [],
    });
    mockAuditPromptFindMany.mockResolvedValue([]);

    await runAudit("run-1", { continueRun: true });

    expect(mockFetchLatest).toHaveBeenCalled();
    expect(mockRunStaticAnalyzers).toHaveBeenCalledTimes(1);
  });

  // A continued run skips the clone phase, so it can find the clone or the
  // working copy of an older release, which can hold symlinks.
  describe.each([
    { source: "a GitHub clone", project: mockGithubProject },
    { source: "a filesystem working copy", project: mockProject },
  ])("a continued run on $source", ({ project }) => {
    beforeEach(() => {
      mockAuditRunFindUnique.mockResolvedValue({
        id: "run-1",
        branch: "main",
        headSha: "sha-current",
        retryCount: 1,
        project,
        results: [],
      });
      mockAuditPromptFindMany.mockResolvedValue([]);
    });

    it("makes it safe before the first read, with the signal of the run", async () => {
      const { signal } = new AbortController();

      await runAudit("run-1", { continueRun: true, signal });

      expect(mockEnsureSafeClone).toHaveBeenCalledExactlyOnceWith(project, signal);
      expect(mockEnsureSafeClone.mock.invocationCallOrder[0]).toBeLessThan(
        mockRevparse.mock.invocationCallOrder[0]
      );
    });

    it("reads nothing when it cannot be made safe", async () => {
      mockEnsureSafeClone.mockRejectedValue(new Error("rebuild failed"));

      await expect(runAudit("run-1", { continueRun: true })).rejects.toThrow("rebuild failed");

      expect(mockRevparse).not.toHaveBeenCalled();
      expect(mockFetchLatest).not.toHaveBeenCalled();
      expect(mockRunStaticAnalyzers).not.toHaveBeenCalled();
    });
  });

  it("reverts expired accepted risks before starting", async () => {
    mockAcceptedRiskFindMany.mockResolvedValue([{ id: "risk-1" }]);
    mockAuditPromptFindMany.mockResolvedValue([]);

    await runAudit("run-1");

    expect(mockFindingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          acceptedRiskId: { in: ["risk-1"] },
          status: "ACCEPTED_RISK",
        }),
        data: expect.objectContaining({ status: "OPEN", acceptedRiskId: null }),
      })
    );
  });

  it("skips expired risk revert when none expired", async () => {
    mockAcceptedRiskFindMany.mockResolvedValue([]);
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);

    await runAudit("run-1");

    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
  });

  it("throws when audit run not found", async () => {
    mockAuditRunFindUnique.mockResolvedValue(null);

    await expect(runAudit("nonexistent")).rejects.toThrow(
      "Audit run nonexistent not found"
    );
  });
});

describe("runAudit — github projects", () => {
  beforeEach(() => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-gh",
      branch: null,
      project: mockGithubProject,
      results: [],
    });
    mockAuditPromptFindMany.mockResolvedValue([]);
  });

  it("fetches latest from remote with the run signal before running audit", async () => {
    const { signal } = new AbortController();
    await runAudit("run-gh", { signal });
    expect(mockFetchLatest.mock.calls[0][0].signal).toBe(signal);
    expect(mockFetchLatest).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-2",
        url: "https://github.com/me/repo.git",
        branch: "main",
        pat: "ghp_decrypted",
      })
    );
  });

  it("uses app installation tokens for github_app projects", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-gh",
      branch: null,
      project: { ...mockGithubProject, repoType: "github_app" },
      results: [],
    });
    mockGetCredentialForProject.mockResolvedValueOnce({
      kind: "app",
      token: "app-token",
      installationId: 123n,
    });

    await runAudit("run-gh");

    expect(mockFetchLatest).toHaveBeenCalledWith(
      expect.objectContaining({ pat: "app-token" })
    );
  });

  it("uses run.branch override when set", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-gh",
      branch: "feature/x",
      project: mockGithubProject,
      results: [],
    });
    await runAudit("run-gh");
    expect(mockFetchLatest).toHaveBeenCalledWith(
      expect.objectContaining({ branch: "feature/x" })
    );
  });

  it("persists effective branch on run when null", async () => {
    await runAudit("run-gh");
    const branchSet = mockAuditRunUpdate.mock.calls.some(
      (c) => c[0].data?.branch === "main"
    );
    expect(branchSet).toBe(true);
  });

  it("throws clear error when credential resolution fails", async () => {
    mockGetCredentialForProject.mockRejectedValueOnce(
      new Error("No GitHub personal access token configured")
    );
    await expect(runAudit("run-gh")).rejects.toThrow(/personal access token/);
    expect(mockFetchLatest).not.toHaveBeenCalled();
  });

  it("throws SourceDisconnectedError when a project disconnects before fetch", async () => {
    mockGetCredentialForProject.mockResolvedValueOnce({
      kind: "disconnected",
      reason: "source_disconnected",
    });
    await expect(runAudit("run-gh")).rejects.toThrow(/disconnected/);
    expect(mockFetchLatest).not.toHaveBeenCalled();
  });

  it("throws when fetchLatest fails", async () => {
    mockFetchLatest.mockRejectedValue(new Error("fatal: remote not found"));
    await expect(runAudit("run-gh")).rejects.toThrow(/remote not found/);
  });

  it("filesystem projects skip fetchLatest", async () => {
    mockAuditRunFindUnique.mockResolvedValue({
      id: "run-1",
      branch: null,
      project: mockProject,
      results: [],
    });
    await runAudit("run-1");
    expect(mockFetchLatest).not.toHaveBeenCalled();
  });
});

describe("runAudit — secret redaction at write boundary", () => {
  it.each(["create", "update"])("stores only public failure text on placeholder %s", async (action) => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockSendPrompt.mockRejectedValueOnce(new Error("Cannot read /srv/private/repo sk-test-failed-domain"));
    if (action === "update") mockAuditResultFindFirst.mockResolvedValue({ id: "existing" });

    await runAudit("run-1");

    const write = action === "create" ? mockAuditResultCreate : mockAuditResultUpdate;
    const { data } = write.mock.calls[0][0];
    const message = "Domain audit failed. The details are in the server log (run run-1).";
    expect(data.markdownRaw).toContain(message);
    expect(data.markdownRefined).toBe(data.markdownRaw);
    expect(JSON.stringify(data)).not.toMatch(/\/srv\/private|sk-test-failed-domain/);
  });

  it("redacts nested coverage values without dropping section status", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockParseAuditResult.mockReturnValue({
      ...defaultParsedResult,
      coverage: {
        sections: [{ title: "Auth", status: "not_covered", reason: "Access denied sk-test-coverage" }],
      },
    });

    await runAudit("run-1");

    expect(mockAuditResultCreate.mock.calls[0][0].data.coverageJson).toEqual({
      sections: [{ title: "Auth", status: "not_covered", reason: "Access denied sk-***REDACTED***" }],
    });
  });

  it("redacts both finding sources before opening the domain transaction", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("DEPENDENCIES")]);
    mockParseAuditResult.mockReturnValue({
      ...defaultParsedResult,
      findings: [{
        severity: "HIGH",
        category: "Dependencies",
        title: "Exposed sk-test-llm",
        description: "Found sk-test-body in package.json",
        filePath: "package.json",
        lineNumber: 1,
        codeSnippet: null,
        suggestion: null,
        findingRef: "H-01",
      }],
    });
    mockFindingsForDomain.mockReturnValue([{
      ...staticFinding,
      title: "Exposed sk-test-static",
      evidence: ["Found sk-test-evidence"],
      raw: { match: "sk-test-raw" },
    }]);
    mockPersistStaticFindingsForResult.mockImplementationOnce(writeStaticFindings);
    const redact = vi.spyOn(secretRedaction, "redactSecrets");
    const redactBody = vi.spyOn(secretRedaction, "redactAndCapFindingBody");
    try {
      await runAudit("run-1");

      expect(mockTransaction).toHaveBeenCalledOnce();
      expect(mockFindingCreateMany.mock.calls[0][0].data[0]).toMatchObject({
        title: "Exposed sk-***REDACTED***",
        description: "Found sk-***REDACTED*** in package.json",
        redactionApplied: true,
      });
      expect(mockStaticFindingCreate.mock.calls[0][0].data).toMatchObject({
        title: "Exposed sk-***REDACTED***",
        redactionApplied: true,
        sourceMetadata: { evidence: ["Found sk-***REDACTED***"], raw: { match: "sk-***REDACTED***" } },
      });
      expect(redact.mock.invocationCallOrder.at(-1)).toBeLessThan(mockTransaction.mock.invocationCallOrder[0]);
      expect(redactBody).toHaveBeenCalledWith(expect.objectContaining({ description: "Found sk-test-body in package.json" }));
      expect(redactBody.mock.invocationCallOrder.at(-1)).toBeLessThan(mockTransaction.mock.invocationCallOrder[0]);
    } finally {
      redactBody.mockRestore();
      redact.mockRestore();
    }
  });

  it("redacts secrets in markdownRaw before persisting the audit result", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockSendPrompt.mockResolvedValue({
      content: "---\ngrade: B\n---\n# Report\nLeaked ghp_abcd1234efgh5678 in source.",
      tokensUsed: 1000,
      durationMs: 500,
      inputTokens: 900,
      outputTokens: 100,
      model: "claude-sonnet-4-20250514",
    });

    await runAudit("run-1");

    const createData = mockAuditResultCreate.mock.calls[0][0].data;
    expect(createData.markdownRaw).not.toContain("ghp_abcd1234efgh5678");
    expect(createData.markdownRaw).not.toContain("abcd1234efgh5678");
    expect(createData.markdownRaw).toContain("ghp_***REDACTED***");
  });

  // Exercise the real parse and write boundaries together. A prebuilt finding
  // would bypass the parser's field limits.
  async function writeReport(content: string) {
    const parser = await vi.importActual<typeof import("@/lib/audit/parser")>("@/lib/audit/parser");
    mockParseAuditResult.mockImplementationOnce(parser.parseAuditResult);
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockSendPrompt.mockResolvedValueOnce({
      // The last section of the output contract, the proof of a complete report.
      content: `${content}\n\n## Coverage`,
      tokensUsed: 1000,
      durationMs: 500,
      inputTokens: 900,
      outputTokens: 100,
      model: "claude-sonnet-4-20250514",
    });
    await runAudit("run-1");
    return mockFindingCreateMany.mock.calls[0][0].data[0];
  }

  it("parses a File field with a long internal run of spaces without rescanning each suffix", async () => {
    const path = "src/a" + " ".repeat(64 * 1024) + "b.ts";
    const row = await writeReport(`### H-01: Missing access check\n- **File**: ${path}`);
    expect(row.filePath).toBe(path);
  });

  it.each(["fake-value", "fake,value", "fake;value"])("omits a quoted secret before file parsing (%#)", async (secret) => {
    const row = await writeReport(`### H-01: Credential\n- **File**: src/TOKEN="${secret}"`);
    expect(row).toMatchObject({
      filePath: null, redactionApplied: true,
      sourceMetadata: { pathRedacted: true, pathDigest: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(JSON.stringify(row)).not.toContain("fake");
  });

  it("omits a sensitive path from an LLM finding and records why", async () => {
    const row = await writeReport("### H-01: Credential\n- **File**: .github/workflows/sk_live_FAKE.yml (line 12)");
    expect(row).toMatchObject({
      filePath: null, redactionApplied: true,
      sourceMetadata: { pathRedacted: true, pathDigest: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(JSON.stringify(row)).not.toContain("sk_live_FAKE");
  });

  it("redacts secrets in finding text fields and flags redactionApplied", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockParseAuditResult.mockReturnValue({
      ...defaultParsedResult,
      findings: [
        {
          severity: "HIGH",
          category: "Auth",
          title: "Hardcoded secret",
          description: "Token ghp_abcd1234efgh5678 is committed.",
          filePath: "auth.ts",
          lineNumber: 42,
          codeSnippet: "const db = 'postgres://app_user:hunter2@db.internal:5432/app'",
          suggestion: "Use API_KEY=your-api-key instead.",
          findingRef: "H-01",
        },
      ],
    });

    await runAudit("run-1");

    const row = mockFindingCreateMany.mock.calls[0][0].data[0];
    expect(row.description).toContain("ghp_***REDACTED***");
    expect(row.description).not.toContain("abcd1234efgh5678");
    expect(row.codeSnippet).toContain("postgres://***REDACTED***@***REDACTED***");
    expect(row.codeSnippet).not.toContain("app_user");
    expect(row.codeSnippet).not.toContain("hunter2");
    // Placeholder secrets are left intact.
    expect(row.suggestion).toContain("your-api-key");
    expect(row.redactionApplied).toBe(true);
  });

  it.each([
    ["description", "**Description:** ", ""],
    ["suggestion", "**Suggestion:** ", ""],
    ["codeSnippet", "```sh\n", "\n```"],
  ])("redacts %s before the field cap cuts off the closing quote", async (field, start, end) => {
    const head = "x".repeat(TEXT_FIELD_MAX_CHARS - 41) + " ";
    const body = `${head}DB_PASSWORD="private credential crossing the cut" more evidence`;
    const row = await writeReport(`### H-01: Credential\n${start}${body}${end}`);

    expect(row[field]).toHaveLength(TEXT_FIELD_MAX_CHARS);
    expect(row[field].slice(-40)).toBe('DB_PASSWORD="***REDACTED***" [truncated]');
    expect(row.redactionApplied).toBe(true);
    expect(mockAuditResultCreate.mock.calls[0][0].data.markdownRaw.includes("private")).toBe(false);
  });

  it("keeps the storage cap when a short value expands on redaction", async () => {
    const body = " TOKEN=a near the end".padStart(TEXT_FIELD_MAX_CHARS, "x");
    const row = await writeReport(`### H-01: Credential\n**Description:** ${body}`);
    expect(row.description).toHaveLength(TEXT_FIELD_MAX_CHARS);
    expect(row.description.endsWith(" [truncated]")).toBe(true);
    expect(row.redactionApplied).toBe(true);
  });

  it("keeps the parser's redaction flag even when the mask is beyond the field cap", async () => {
    const body = `${"x".repeat(TEXT_FIELD_MAX_CHARS)} sk-fake`;
    const row = await writeReport(`### H-01: Credential\n**Description:** ${body}`);
    expect(row.description.includes("***REDACTED***")).toBe(false);
    expect(row.redactionApplied).toBe(true);
  });

  it("applies the quoted-value limit once, before masking shortens an embedded key", async () => {
    const body = `TOKEN="sk-${"x".repeat(512)} tail" ${"y".repeat(TEXT_FIELD_MAX_CHARS)}`;
    const row = await writeReport(`### H-01: Credential\n**Description:** ${body}`);
    expect(row.description.startsWith('TOKEN="sk-***REDACTED*** tail" ')).toBe(true);
    expect(row.description).toHaveLength(TEXT_FIELD_MAX_CHARS);
  });

  it("leaves redactionApplied false when a finding has no detectable secret", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockParseAuditResult.mockReturnValue({
      ...defaultParsedResult,
      findings: [
        {
          severity: "LOW",
          category: "Style",
          title: "Naming nit",
          description: "Prefer camelCase here.",
          filePath: "util.ts",
          lineNumber: 5,
          codeSnippet: "const x = 1;",
          suggestion: "Rename the variable.",
          findingRef: "L-01",
        },
      ],
    });

    await runAudit("run-1");

    const row = mockFindingCreateMany.mock.calls[0][0].data[0];
    expect(row.redactionApplied).toBe(false);
  });

  it("redacts a secret embedded in the finding title", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockParseAuditResult.mockReturnValue({
      ...defaultParsedResult,
      findings: [
        {
          severity: "HIGH",
          category: "Auth",
          title: "Hardcoded token ghp_abcd1234efgh5678 in config",
          description: "A secret is committed.",
          filePath: "auth.ts",
          lineNumber: 42,
          codeSnippet: null,
          suggestion: null,
          findingRef: "H-01",
        },
      ],
    });

    await runAudit("run-1");

    const row = mockFindingCreateMany.mock.calls[0][0].data[0];
    expect(row.title).toContain("ghp_***REDACTED***");
    expect(row.title).not.toContain("abcd1234efgh5678");
    expect(row.redactionApplied).toBe(true);
  });

  it("redacts a secret embedded in the audit result summary", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("SECURITY")]);
    mockParseAuditResult.mockReturnValue({
      ...defaultParsedResult,
      summary: "Main risk: hardcoded ghp_abcd1234efgh5678 committed to the repo.",
    });

    await runAudit("run-1");

    const createData = mockAuditResultCreate.mock.calls[0][0].data;
    expect(createData.summary).toContain("ghp_***REDACTED***");
    expect(createData.summary).not.toContain("abcd1234efgh5678");
  });
});

/**
 * A cancel has to actually stop the run.
 *
 * Regression cover for a production run (2026-08-20): the audit ran 2h10m and
 * $65.88 past a user cancel because nothing between the cancel route and the
 * domain loop carried the news. It finished all 16 domains, held the
 * `concurrency: 1` worker so the replacement run could not start, then threw
 * every result away at the PARSING transition because the run was terminal.
 */
describe("runAudit cancellation", () => {
  const cancelableWatcher = () => {
    const controller = new AbortController();
    const stop = vi.fn();
    mockWatchRunCancellation.mockResolvedValue({ signal: controller.signal, stop });
    return { controller, stop };
  };

  it("does not start the next phase after the run is canceled", async () => {
    mockDetectAuditPhases.mockResolvedValue({
      phases: [[AuditDomain.ARCHITECTURE], [AuditDomain.SECURITY]],
      detectedAt: new Date().toISOString(),
    });
    mockAuditPromptFindMany.mockResolvedValue([
      makePrompt("ARCHITECTURE"),
      makePrompt("SECURITY"),
    ]);
    const { controller } = cancelableWatcher();
    // The user presses stop while the first domain is in flight.
    mockSendPrompt.mockImplementationOnce(async () => {
      controller.abort();
      return {
        content: "---\ngrade: B\n---\n# Report",
        tokensUsed: 100,
        durationMs: 10,
        inputTokens: 90,
        outputTokens: 10,
        model: "claude-sonnet-4-20250514",
      };
    });

    await runAudit("run-1");

    expect(mockSendPrompt).toHaveBeenCalledTimes(1);
  });

  it("does not start the remaining domains of a CLI phase after a cancel", async () => {
    // The CLI engines run a phase's domains sequentially, so the check has to sit
    // inside the loop — not only between phases.
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "auto",
    });
    mockDetectAuditPhases.mockResolvedValue({
      phases: [[AuditDomain.ARCHITECTURE, AuditDomain.SECURITY, AuditDomain.TESTING]],
      detectedAt: new Date().toISOString(),
    });
    mockAuditPromptFindMany.mockResolvedValue([
      makePrompt("ARCHITECTURE"),
      makePrompt("SECURITY"),
      makePrompt("TESTING"),
    ]);
    const { controller } = cancelableWatcher();
    mockSendPromptViaCli.mockImplementationOnce(async () => {
      controller.abort();
      return {
        content: "---\ngrade: B\n---\n# CLI Report",
        tokensUsed: 0,
        durationMs: 10,
        inputTokens: 0,
        outputTokens: 0,
        model: "claude-sonnet-5",
      };
    });

    await runAudit("run-1");

    expect(mockSendPromptViaCli).toHaveBeenCalledTimes(1);
  });

  it("threads the cancellation signal into the CLI engine call", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "auto",
    });
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    const { controller } = cancelableWatcher();

    await runAudit("run-1");

    const options = mockSendPromptViaCli.mock.calls[0][3];
    expect(options?.signal).toBeDefined();
    // Aborting the run signal must abort what the engine received.
    controller.abort();
    expect(options?.signal?.aborted).toBe(true);
  });

  it("writes no failure placeholder for a domain stopped by a cancel", async () => {
    // A canceled domain is not a failed domain. Writing a placeholder would
    // fabricate a "domain failed" report row for work the user called off.
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    const { controller } = cancelableWatcher();
    mockSendPrompt.mockImplementation(async () => {
      controller.abort();
      throw new AuditCanceledError("Claude CLI call canceled");
    });

    await runAudit("run-1");

    expect(mockAuditResultCreate).not.toHaveBeenCalled();
  });

  it("records a turn paid before a cancel once, without failing the run", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "database",
    });
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    const { controller } = cancelableWatcher();
    // The first turn is billed, then the user presses stop: the SDK loop
    // rejects with the usage it had already paid for.
    mockSendPromptViaSdk.mockImplementation(async () => {
      controller.abort();
      throw new SdkLoopError("Request was aborted.", paidSdkPartial);
    });

    // The worker sends the failure email only for a run that throws or fails.
    await expect(runAudit("run-1")).resolves.toBeUndefined();

    expect(mockApiUsageCreate).toHaveBeenCalledOnce();
    expect(mockApiUsageCreate.mock.calls[0][0].data).toMatchObject({
      model: "claude-sonnet-4-20250514",
      inputTokens: 20,
      outputTokens: 10,
      cacheReadTokens: 5,
      cacheCreationTokens: 2,
      auditResultId: undefined,
      metadata: {
        lostWork: true,
        trigger: "runner_retry",
        retryAttempt: 1,
        domain: "ARCHITECTURE",
      },
    });
    expect(mockAuditRunUpdateMany.mock.calls.some(isFailedTransition)).toBe(false);
    expect(mockAuditResultCreate).not.toHaveBeenCalled();
    expect(mockSendPromptViaSdk).toHaveBeenCalledTimes(1);
  });

  it("does not retry a domain that was stopped by a cancel", async () => {
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_cli",
      backend: "claude_cli",
      source: "auto",
    });
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    const { controller } = cancelableWatcher();
    mockSendPromptViaCli.mockImplementation(async () => {
      controller.abort();
      throw new AuditCanceledError("Claude CLI call canceled");
    });

    await runAudit("run-1");

    // maxAttempts is 2 for the CLI engines — a cancel must not consume the second.
    expect(mockSendPromptViaCli).toHaveBeenCalledTimes(1);
  });

  it("tears the watcher down on the way out", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    const { stop } = cancelableWatcher();

    await runAudit("run-1");

    expect(stop).toHaveBeenCalled();
  });

  it("stops with AuditCanceledError, not the default phases, when the run is canceled during phase detection", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    const { controller, stop } = cancelableWatcher();
    // The user presses stop while the detection call is in flight. The API
    // engines reject with their SDK's own abort error.
    mockDetectAuditPhases.mockImplementationOnce(async () => {
      controller.abort();
      throw new Error("Request was aborted.");
    });

    await expect(runAudit("run-1")).rejects.toBeInstanceOf(AuditCanceledError);

    expect(vi.mocked(log.error)).not.toHaveBeenCalledWith(
      "[AuditRunner] Phase detection failed — falling back to defaults",
      expect.anything()
    );
    expect(mockSendPrompt).not.toHaveBeenCalled();
    expect(mockDetectAuditPhases.mock.calls[0][2].signal).toBe(controller.signal);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("uses the caller's signal and creates no watcher of its own", async () => {
    mockAuditPromptFindMany.mockResolvedValue([makePrompt("ARCHITECTURE")]);
    const controller = new AbortController();

    await runAudit("run-1", { signal: controller.signal });

    expect(mockWatchRunCancellation).not.toHaveBeenCalled();
    expect(mockDetectAuditPhases.mock.calls[0][2].signal).toBe(controller.signal);
    // The caller owns the signal: the run does not abort it on the way out.
    expect(controller.signal.aborted).toBe(false);
  });
});

describe("runSingleDomain cancellation", () => {
  const certified = {
    grade: null,
    gradeRefined: "B",
    findingsCompleteAt: new Date("2026-11-30T12:00:00Z"),
  };

  beforeEach(() => {
    graphEnv.domainMatchEnabled = true;
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockAuditPromptFindFirst.mockResolvedValue(makePrompt("ARCHITECTURE"));
    mockRefineAuditRun.mockResolvedValue({ status: "COMPLETED" });
    mockRunDomainMatch.mockResolvedValue({ status: "COMPLETED", matchId: "match-1" });
    // The older result is live before the re-audit and retired after it; the
    // newer result is the one the re-audit wrote.
    mockAuditResultFindFirst.mockImplementation(
      async ({ where, select }: { where: { id?: string }; select: Record<string, boolean> }) => {
        if (where.id === "old-result") return { id: "old-result" };
        if (where.id === "new-result") return { id: "new-result", ...certified };
        return select.findingsCompleteAt ? { id: "old-result", ...certified } : { id: "new-result" };
      }
    );
  });

  afterEach(() => {
    graphEnv.domainMatchEnabled = false;
  });

  function runInStatus(status: string) {
    mockAuditRunFindFirst.mockResolvedValue({
      id: "run-1",
      projectId: "project-1",
      status,
      branch: null,
      offMain: false,
      engine: "claude_api",
      engineModel: null,
      keySource: "managed",
    });
  }

  function completedCodexRun() {
    mockAuditRunFindFirst.mockResolvedValue({
      id: "run-1", status: "COMPLETED", engine: "codex_cli", engineModel: "@default",
      projectId: "project-1", branch: null, keySource: "managed",
    });
  }

  it("keeps the stored CLI snapshot even when an older worker payload supplies a newer setting", async () => {
    completedCodexRun();
    mockResolveAuditBackend.mockResolvedValue({ engine: "codex_cli", backend: "codex_cli", source: "database" });
    await runSingleDomain("project-1", AuditDomain.ARCHITECTURE, {
      auditRunId: "run-1", engine: "codex_cli", engineModel: "later-model",
    });
    expect(mockSendPromptViaCodexCli.mock.calls[0][3]?.model).toBe("@default");
    const selection = { engine: "codex_cli", engineModel: "@default", keySource: "managed" };
    expect(mockRefineAuditRun.mock.calls[0][1].selection).toEqual(selection);
    expect(mockRunDomainMatch.mock.calls[0][0]).toMatchObject(selection);
  });

  it.each(["claude_api", "claude_sdk"] as const)("keeps the authorized BYOK payer when switching from CLI to %s", async (engine) => {
    completedCodexRun();
    mockResolveAuditBackend.mockResolvedValue({ engine, backend: engine, source: "database" });
    mockUserFindUnique.mockResolvedValue({ anthropicApiKeyEncrypted: "encrypted", anthropicApiKeyStatus: "valid" });
    await runSingleDomain("project-1", AuditDomain.ARCHITECTURE, {
      auditRunId: "run-1", engine, keySource: "byok",
    });
    expect(mockResolveAuditBackend).toHaveBeenCalledWith(engine, { allowMissingApiKey: true });
    const options = engine === "claude_api" ? mockSendPrompt.mock.calls[0][2] : mockSendPromptViaSdk.mock.calls[0][3];
    expect(options).toMatchObject({ keySource: "byok", apiKey: "test-user-key" });
    const selection = { engine, engineModel: null, keySource: "byok" };
    expect(mockRefineAuditRun.mock.calls[0][1].selection).toEqual(selection);
    expect(mockRunDomainMatch.mock.calls[0][0]).toMatchObject(selection);
    expect(mockAuditRunUpdate).not.toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ keySource: expect.anything() }),
    }));
  });

  it("does not charge the instance for an older CLI-to-API job with no payer decision", async () => {
    completedCodexRun();
    await expect(runSingleDomain("project-1", AuditDomain.ARCHITECTURE, {
      auditRunId: "run-1", engine: "claude_api",
    })).rejects.toThrow(/start the re-audit again/i);
    expect(mockSendPrompt).not.toHaveBeenCalled();
    expect(mockAuditRunUpdate).not.toHaveBeenCalled();
  });

  it("keeps a managed launch on the instance even when the report and project both use BYOK", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      id: "run-1", status: "COMPLETED", engine: "claude_api", engineModel: null,
      projectId: "project-1", branch: null, keySource: "byok",
    });
    mockProjectFindFirst.mockResolvedValue({ ...mockProject, useByok: true });
    await runSingleDomain("project-1", AuditDomain.ARCHITECTURE, {
      auditRunId: "run-1", engine: "claude_api", keySource: "managed",
    });
    expect(mockResolveAuditBackend).toHaveBeenCalledWith("claude_api", { allowMissingApiKey: false });
    expect(mockSendPrompt.mock.calls[0][2]).not.toHaveProperty("apiKey");
    expect(mockRefineAuditRun.mock.calls[0][1].selection.keySource).toBe("managed");
    expect(mockRunDomainMatch.mock.calls[0][0].keySource).toBe("managed");
  });

  it("never falls back to managed funds if the BYOK key is removed after launch", async () => {
    completedCodexRun();
    mockUserFindUnique.mockResolvedValue(null);
    await expect(runSingleDomain("project-1", AuditDomain.ARCHITECTURE, {
      auditRunId: "run-1", engine: "claude_api", keySource: "byok",
    })).rejects.toThrow(/no Anthropic API key/i);
    expect(mockSendPrompt).not.toHaveBeenCalled();
    expect(mockRefineAuditRun).not.toHaveBeenCalled();
    expect(mockRunDomainMatch).not.toHaveBeenCalled();
  });

  it("switches a domain from OpenRouter to Codex without inheriting the OpenRouter model", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      id: "run-1", status: "COMPLETED", engine: "openrouter", engineModel: "x-ai/grok-4.6",
      projectId: "project-1", branch: null, keySource: "managed",
    });
    mockResolveAuditBackend.mockResolvedValue({ engine: "codex_cli", backend: "codex_cli", source: "database" });
    readModel.mockResolvedValue({ value: "current-codex" });
    await runSingleDomain("project-1", AuditDomain.ARCHITECTURE, {
      auditRunId: "run-1", engine: "codex_cli",
    });
    expect(mockSendPromptViaCodexCli.mock.calls[0][3]?.model).toBe("current-codex");
    const selection = { engine: "codex_cli", engineModel: "current-codex", keySource: "managed" };
    expect(mockRefineAuditRun.mock.calls[0][1].selection).toEqual(selection);
    expect(mockRunDomainMatch.mock.calls[0][0]).toMatchObject(selection);
  });

  it("watches a run it owns and passes the signal to refinement and to the domain match", async () => {
    runInStatus("RUNNING");
    const controller = new AbortController();
    const stop = vi.fn();
    mockWatchRunCancellation.mockResolvedValue({ signal: controller.signal, stop });

    await runSingleDomain("project-1", AuditDomain.ARCHITECTURE, { auditRunId: "run-1" });

    expect(mockWatchRunCancellation).toHaveBeenCalledExactlyOnceWith("run-1");
    expect(vi.mocked(materializeFsWorkingCopy).mock.calls[0][1]?.signal).toBe(controller.signal);
    expect(mockRefineAuditRun).toHaveBeenCalledWith("run-1", {
      scopeAuditResultId: "new-result",
      selection: { engine: "claude_api", engineModel: null, keySource: "managed" },
      signal: controller.signal,
    });
    expect(mockRunDomainMatch).toHaveBeenCalledTimes(1);
    expect(mockRunDomainMatch.mock.calls[0][0].signal).toBe(controller.signal);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("forwards the caller signal to single-domain fetch without another watcher", async () => {
    runInStatus("RUNNING");
    const { signal } = new AbortController();
    mockProjectFindFirst.mockResolvedValue({ ...mockGithubProject, id: "project-1" });
    await runSingleDomain("project-1", AuditDomain.ARCHITECTURE, { auditRunId: "run-1", signal });
    expect(mockFetchLatest.mock.calls[0][0].signal).toBe(signal);
    expect(mockWatchRunCancellation).not.toHaveBeenCalled();
  });

  it("keeps watching an active run when a project lock also guards its checkout", async () => {
    runInStatus("RUNNING");
    const controller = new AbortController();
    const stop = vi.fn();
    mockWatchRunCancellation.mockResolvedValue({ signal: controller.signal, stop });
    await runSingleDomain("project-1", AuditDomain.ARCHITECTURE, {
      auditRunId: "run-1", lockSignal: new AbortController().signal,
    });
    controller.abort();
    expect(vi.mocked(materializeFsWorkingCopy).mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("creates no watcher when it re-scores a COMPLETED run", async () => {
    runInStatus("COMPLETED");

    await runSingleDomain("project-1", AuditDomain.ARCHITECTURE, { auditRunId: "run-1" });

    expect(mockWatchRunCancellation).not.toHaveBeenCalled();
    expect(mockRefineAuditRun).toHaveBeenCalledWith("run-1", {
      scopeAuditResultId: "new-result", selection: { engine: "claude_api", engineModel: null, keySource: "managed" },
    });
    expect(mockRunDomainMatch.mock.calls[0][0]).not.toHaveProperty("signal");
  });

  it("throws a cancel from the domain match on instead of logging it as a match failure", async () => {
    runInStatus("RUNNING");
    const controller = new AbortController();
    mockWatchRunCancellation.mockResolvedValue({ signal: controller.signal, stop: vi.fn() });
    mockRunDomainMatch.mockImplementationOnce(async () => {
      controller.abort();
      throw new AuditCanceledError();
    });

    await expect(
      runSingleDomain("project-1", AuditDomain.ARCHITECTURE, { auditRunId: "run-1" })
    ).rejects.toBeInstanceOf(AuditCanceledError);

    expect(vi.mocked(log.error)).not.toHaveBeenCalledWith(
      "[AuditRunner] Single domain finding match failed",
      expect.anything()
    );
  });
});

describe("runSingleDomain lost work", () => {
  beforeEach(() => {
    mockProjectFindFirst.mockResolvedValue(mockProject);
    mockAuditPromptFindFirst.mockResolvedValue(makePrompt("ARCHITECTURE"));
    mockResolveAuditBackend.mockResolvedValue({
      engine: "claude_sdk",
      backend: "claude_sdk",
      source: "database",
    });
  });

  function runInStatus(status: string) {
    mockAuditRunFindFirst.mockResolvedValue({
      id: "run-1",
      projectId: "project-1",
      status,
      branch: null,
      offMain: false,
      engine: "claude_sdk",
      engineModel: null,
      keySource: "managed",
    });
  }

  it("stores a public failure on the run it owns while rethrowing the original error", async () => {
    runInStatus("RUNNING");
    const error = new Error("CLI failed at /srv/private/repo sk-test-owned-run");
    mockSendPromptViaSdk.mockRejectedValueOnce(error);

    await expect(
      runSingleDomain("project-1", AuditDomain.ARCHITECTURE, { auditRunId: "run-1" })
    ).rejects.toBe(error);

    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "FAILED",
        errorMessage: "Audit failed. The details are in the server log (run run-1).",
      }),
    }));
  });

  it("records a re-audit that fails with a partial result exactly once", async () => {
    runInStatus("COMPLETED");
    const failure = new SdkLoopError("fatal SDK failure", paidSdkPartial);
    mockSendPromptViaSdk.mockRejectedValue(failure);

    await expect(
      runSingleDomain("project-1", AuditDomain.ARCHITECTURE, { auditRunId: "run-1" })
    ).rejects.toBe(failure);

    expect(mockApiUsageCreate).toHaveBeenCalledOnce();
    expect(mockApiUsageCreate.mock.calls[0][0].data).toMatchObject({
      userId: "user-1",
      projectId: "project-1",
      auditRunId: "run-1",
      kind: "AUDIT",
      model: "claude-sonnet-4-20250514",
      inputTokens: 20,
      outputTokens: 10,
      cacheReadTokens: 5,
      cacheCreationTokens: 2,
      auditResultId: undefined,
      metadata: {
        lostWork: true,
        trigger: "runner_retry",
        retryAttempt: 1,
        reason: "other",
        domain: "ARCHITECTURE",
      },
    });
  });

  it("records a re-audit stopped by a cancel after a paid turn exactly once", async () => {
    runInStatus("RUNNING");
    const controller = new AbortController();
    mockWatchRunCancellation.mockResolvedValue({ signal: controller.signal, stop: vi.fn() });
    mockSendPromptViaSdk.mockImplementation(async () => {
      controller.abort();
      throw new SdkLoopError("Request was aborted.", paidSdkPartial);
    });

    await expect(
      runSingleDomain("project-1", AuditDomain.ARCHITECTURE, { auditRunId: "run-1" })
    ).rejects.toBeInstanceOf(SdkLoopError);

    expect(mockApiUsageCreate).toHaveBeenCalledOnce();
    expect(mockApiUsageCreate.mock.calls[0][0].data.metadata).toMatchObject({
      lostWork: true,
      trigger: "runner_retry",
      domain: "ARCHITECTURE",
    });
  });
});
