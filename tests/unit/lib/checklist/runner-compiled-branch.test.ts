// @vitest-environment node
/**
 * The three hook points of the compiled branch in runAudit:
 *   - `compiledDomains = []` (or a legacy run row without the column) keeps
 *     today's chain: no checklist call, no access to any checklist table;
 *   - a compiled domain goes to `runCompiledDomain`, the others to `runDomain`,
 *     in the same run; `finalizeChecklistRun` runs after the loop, before
 *     PARSING;
 *   - a failed setup stops the run before any domain;
 *   - `continueRun` skips a compiled domain that already has its result.
 */
import os from "node:os";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), apiCall: vi.fn(), apiError: vi.fn() },
}));

const mocks = vi.hoisted(() => ({
  sendPromptViaCli: vi.fn(),
  prepareChecklistRun: vi.fn(),
  runCompiledDomain: vi.fn(),
  finalizeChecklistRun: vi.fn(),
  watchRunCancellation: vi.fn(),
  ensureGraphFresh: vi.fn(),
  graphIndexing: false,
  accessed: new Set<string>(),
  calls: [] as Array<{ model: string; method: string; args: unknown[] }>,
  handlers: {} as Record<string, Record<string, (...args: unknown[]) => unknown>>,
}));

vi.mock("@/lib/checklist/run", () => ({
  prepareChecklistRun: (...args: unknown[]) => mocks.prepareChecklistRun(...args),
  runCompiledDomain: (...args: unknown[]) => mocks.runCompiledDomain(...args),
  finalizeChecklistRun: (...args: unknown[]) => mocks.finalizeChecklistRun(...args),
}));

vi.mock("@/lib/audit/claude-client", () => ({ sendPrompt: vi.fn() }));
vi.mock("@/lib/audit/claude-sdk-client", () => ({ sendPromptViaSdk: vi.fn() }));
vi.mock("@/lib/audit/codex-cli-client", () => ({ sendPromptViaCodexCli: vi.fn() }));
vi.mock("@/lib/audit/claude-cli-client", () => ({
  sendPromptViaCli: (...args: unknown[]) => mocks.sendPromptViaCli(...args),
}));
vi.mock("@/lib/audit/openrouter-client", () => ({
  sendPromptViaOpenRouter: vi.fn(),
  sendOpenRouterCompletion: vi.fn(),
}));
vi.mock("@/lib/audit/run-cancellation", () => ({
  watchRunCancellation: (...args: unknown[]) => mocks.watchRunCancellation(...args),
  CANCELLATION_POLL_MS: 15_000,
}));
vi.mock("@/lib/repo/git-head", () => ({ readRepoRootHeadSha: vi.fn().mockResolvedValue("sha-current") }));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: vi.fn().mockResolvedValue({ engine: "claude_cli", backend: "claude_cli", source: "database" }),
}));
vi.mock("@/lib/audit/phase-detector", () => ({ detectAuditPhases: vi.fn() }));
vi.mock("@/lib/audit/static-analyzers", () => ({
  runStaticAnalyzers: vi.fn().mockResolvedValue({ findings: [], diagnostics: [], results: [] }),
  renderStaticAnalyzerEvidence: vi.fn().mockReturnValue(""),
  findingsForDomain: vi.fn().mockReturnValue([]),
  persistStaticFindingsForResult: vi.fn().mockResolvedValue(0),
}));
vi.mock("@/lib/env", () => ({ validateEnv: () => ({ AUDIT_GRAPH_INDEXING_ENABLED: mocks.graphIndexing }) }));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK") }),
}));
vi.mock("@/lib/audit/graph/fresh", () => ({
  ensureGraphFresh: (...args: unknown[]) => mocks.ensureGraphFresh(...args),
}));
vi.mock("@/lib/audit/graph/context", () => ({ buildGraphContext: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/github/repo-manager", () => ({
  resolveLocalPath: (project: { repoPath: string }) => project.repoPath,
  fetchLatest: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/github/ensure-safe-clone", () => ({ ensureSafeClone: async () => {} }));

// Every prisma access goes through this proxy, so the test can assert which
// models a run touched — the checklist tables must stay untouched on today's path.
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, model: string, client) {
        if (model === "$transaction") {
          return (write: (tx: object) => Promise<unknown>) => write(client);
        }
        mocks.accessed.add(model);
        return new Proxy(
          {},
          {
            get(_inner, method: string) {
              return (...args: unknown[]) => {
                mocks.calls.push({ model, method, args });
                const handler = mocks.handlers[model]?.[method];
                return Promise.resolve(handler ? handler(...args) : defaultResult(method, args));
              };
            },
          }
        );
      },
    }
  ),
}));

function defaultResult(method: string, args: unknown[]): unknown {
  if (method === "findMany" || method === "groupBy") return [];
  if (method === "createMany") return { count: (args[0] as { data: unknown[] }).data.length };
  if (method === "updateMany" || method === "deleteMany") return { count: 1 };
  if (method === "aggregate") return { _sum: {} };
  if (method === "count") return 0;
  if (method === "create" || method === "update") return { id: "row-1" };
  return null;
}

import { runAudit } from "@/lib/audit/runner";

const CHECKLIST_MODELS = [
  "checklistRun",
  "checkResult",
  "checklistVersion",
  "checklistItem",
  "checklistDeviation",
  "checklistObservation",
  "acceptedRiskElement",
  "judgedAnswer",
];

const REPO = os.tmpdir();

const project = {
  id: "project-1",
  name: "Fixture",
  repoType: "filesystem",
  repoPath: REPO,
  branch: "main",
  userId: "user-1",
  useByok: false,
  lastIndexedSha: null,
  monthlyUsdCap: null,
  capOverrideUsd: null,
  capOverrideExpiresAt: null,
  config: { auditPhases: { phases: [["SECURITY", "ARCHITECTURE"]], detectedAt: "2026-09-01T00:00:00.000Z" } },
};

const prompt = (domain: string) => ({
  id: `prompt-${domain}`,
  domain,
  name: domain,
  content: `Audit ${domain}`,
  version: 1,
  active: true,
  promptConfigs: [],
});

function runRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    status: "PENDING",
    engine: "claude_cli",
    engineModel: null,
    keySource: null,
    branch: null,
    headSha: null,
    retryCount: 0,
    previousRunId: null,
    project,
    results: [],
    ...overrides,
  };
}

function setRun(row: Record<string, unknown>) {
  mocks.handlers = {
    auditRun: { findUnique: () => row },
    auditPrompt: { findMany: () => [prompt("SECURITY"), prompt("ARCHITECTURE")] },
    auditResult: {
      create: () => ({ id: "result-1" }),
      findMany: () => [
        {
          id: "result-1",
          grade: null,
          gradeRefined: "B",
          findingsCompleteAt: new Date("2026-09-01T00:00:00.000Z"),
          createdAt: new Date("2026-09-01T00:00:00.000Z"),
          auditPrompt: { domain: "SECURITY" },
        },
      ],
    },
    project: { findUnique: () => ({ createdAt: new Date(), monthlyUsdCap: null, capOverrideUsd: null, capOverrideExpiresAt: null }) },
  };
}

function statusWrites(status: string) {
  return mocks.calls.filter(
    (call) =>
      call.model === "auditRun" &&
      call.method === "updateMany" &&
      (call.args[0] as { data?: { status?: string } }).data?.status === status
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.accessed.clear();
  mocks.calls.length = 0;
  mocks.graphIndexing = false;
  mocks.ensureGraphFresh.mockResolvedValue({ status: "no-graph" });
  mocks.sendPromptViaCli.mockResolvedValue({
    content: "---\ngrade: B\n---\n# CLI Report\n\n## Coverage",
    tokensUsed: 0,
    durationMs: 10,
    inputTokens: 0,
    outputTokens: 0,
    model: "claude-sonnet-5",
  });
  mocks.watchRunCancellation.mockResolvedValue({ signal: new AbortController().signal, stop: vi.fn() });
  mocks.runCompiledDomain.mockResolvedValue(undefined);
  mocks.finalizeChecklistRun.mockResolvedValue(undefined);
});

describe("runAudit — compiled branch hooks", () => {
  it.each([
    ["compiledDomains = []", runRow({ compiledDomains: [] })],
    ["a run row without the column", runRow()],
  ])("%s keeps today's chain and touches no checklist table", async (_label, row) => {
    setRun(row);

    await runAudit("run-1");

    expect(mocks.prepareChecklistRun).not.toHaveBeenCalled();
    expect(mocks.runCompiledDomain).not.toHaveBeenCalled();
    expect(mocks.finalizeChecklistRun).not.toHaveBeenCalled();
    expect(mocks.sendPromptViaCli).toHaveBeenCalledTimes(2);
    expect(statusWrites("PARSING")).toHaveLength(1);
    for (const model of CHECKLIST_MODELS) expect(mocks.accessed.has(model)).toBe(false);
  });

  it("routes a compiled domain to runCompiledDomain and the others to runDomain, then finalizes before PARSING", async () => {
    setRun(runRow({ compiledDomains: ["SECURITY"] }));
    const ctx = { status: "ready", compiledDomains: new Set(["SECURITY"]) };
    mocks.prepareChecklistRun.mockResolvedValue(ctx);
    let parsingSeenAtFinalize = -1;
    mocks.finalizeChecklistRun.mockImplementation(async () => {
      parsingSeenAtFinalize = statusWrites("PARSING").length;
    });

    await runAudit("run-1");

    // Graph indexing is off: the checklist gets no graph store.
    expect(mocks.prepareChecklistRun).toHaveBeenCalledWith("run-1", { hasGraph: false });
    expect(mocks.runCompiledDomain).toHaveBeenCalledOnce();
    const [passedCtx, passedPrompt, signal] = mocks.runCompiledDomain.mock.calls[0];
    expect(passedCtx).toBe(ctx);
    expect(passedPrompt).toMatchObject({ id: "prompt-SECURITY", domain: "SECURITY" });
    expect(signal).toBeInstanceOf(AbortSignal);
    // Only ARCHITECTURE went to the LLM.
    expect(mocks.sendPromptViaCli).toHaveBeenCalledOnce();
    expect(mocks.sendPromptViaCli.mock.calls[0][1]).toContain("Domain: ARCHITECTURE");
    expect(mocks.finalizeChecklistRun).toHaveBeenCalledWith(ctx);
    expect(parsingSeenAtFinalize).toBe(0);
    expect(statusWrites("PARSING")).toHaveLength(1);
  });

  it.each([
    ["fresh", true],
    ["indexed", true],
    ["skipped", false],
    ["no-graph", false],
  ])("a graph check that says %s gives the checklist hasGraph %s", async (status, hasGraph) => {
    mocks.graphIndexing = true;
    mocks.ensureGraphFresh.mockResolvedValue({ status });
    setRun(runRow({ compiledDomains: ["SECURITY"] }));
    mocks.prepareChecklistRun.mockResolvedValue({ status: "ready", compiledDomains: new Set(["SECURITY"]) });

    await runAudit("run-1");

    expect(mocks.prepareChecklistRun).toHaveBeenCalledWith("run-1", { hasGraph });
  });

  it("a failed setup stops the run before any domain", async () => {
    setRun(runRow({ compiledDomains: ["SECURITY"] }));
    mocks.prepareChecklistRun.mockResolvedValue({ status: "failed" });

    await runAudit("run-1");

    expect(mocks.runCompiledDomain).not.toHaveBeenCalled();
    expect(mocks.sendPromptViaCli).not.toHaveBeenCalled();
    expect(mocks.finalizeChecklistRun).not.toHaveBeenCalled();
    expect(statusWrites("PARSING")).toHaveLength(0);
  });

  it("continueRun skips a compiled domain whose result is already written", async () => {
    setRun(
      runRow({
        compiledDomains: ["SECURITY"],
        status: "RUNNING",
        results: [
          { id: "r-sec", grade: "D", gradeRefined: "D", markdownRaw: "# SECURITY — compiled checklist", auditPrompt: { domain: "SECURITY" } },
        ],
      })
    );
    const ctx = { status: "ready", compiledDomains: new Set(["SECURITY"]) };
    mocks.prepareChecklistRun.mockResolvedValue(ctx);

    await runAudit("run-1", { continueRun: true });

    expect(mocks.runCompiledDomain).not.toHaveBeenCalled();
    expect(mocks.sendPromptViaCli).toHaveBeenCalledOnce();
    expect(mocks.finalizeChecklistRun).toHaveBeenCalledWith(ctx);
  });

  it("a compiled domain that throws gets the usual failure placeholder; the run still finalizes", async () => {
    setRun(runRow({ compiledDomains: ["SECURITY"] }));
    const ctx = { status: "ready", compiledDomains: new Set(["SECURITY"]) };
    mocks.prepareChecklistRun.mockResolvedValue(ctx);
    mocks.runCompiledDomain.mockRejectedValue(new Error("check store unavailable"));

    await runAudit("run-1");

    const placeholder = mocks.calls.find(
      (call) =>
        call.model === "auditResult" &&
        call.method === "create" &&
        String((call.args[0] as { data: { markdownRaw: string } }).data.markdownRaw).includes("SECURITY Audit Failed")
    );
    expect(placeholder).toBeDefined();
    expect(mocks.finalizeChecklistRun).toHaveBeenCalledWith(ctx);
  });
});
