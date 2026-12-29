import { beforeEach, describe, expect, it, vi } from "vitest";

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockAuditPromptFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdateMany = vi.hoisted(() => vi.fn());
const mockAuditResultFindMany = vi.hoisted(() => vi.fn());
const mockAuditResultCreate = vi.hoisted(() => vi.fn());
const mockAuditResultFindFirst = vi.hoisted(() => vi.fn());
const mockAuditResultDeleteMany = vi.hoisted(() => vi.fn());
const mockFindingDeleteMany = vi.hoisted(() => vi.fn());
const mockFindingCreateMany = vi.hoisted(() => vi.fn());
const mockFindingGroupBy = vi.hoisted(() => vi.fn());
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
const mockSendPromptViaCodexCli = vi.hoisted(() => vi.fn());
const mockParseAuditResult = vi.hoisted(() => vi.fn());
const mockPersistStaticFindingsForResult = vi.hoisted(() => vi.fn());
const mockRunStaticAnalyzers = vi.hoisted(() => vi.fn());
const mockRefineAuditRun = vi.hoisted(() => vi.fn());
const mockRecordUsage = vi.hoisted(() => vi.fn());
const mockMaterializeFsWorkingCopy = vi.hoisted(() => vi.fn());
const mockAuditResultUpdateMany = vi.hoisted(() => vi.fn());
const mockFindingUpdateMany = vi.hoisted(() => vi.fn());
const mockGetCredentialForProject = vi.hoisted(() => vi.fn());
const mockFetchLatest = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());
const mockTransactionCommitted = vi.fn();
const mockAuditResultMarkComplete = vi.fn();
const transactionClient = {
  finding: { updateMany: mockFindingUpdateMany, createMany: mockFindingCreateMany },
  auditResult: {
    updateMany: mockAuditResultUpdateMany,
    create: mockAuditResultCreate,
    update: mockAuditResultMarkComplete,
  },
};

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (...args: unknown[]) => mockTransaction(...args),
    project: { findFirst: (...args: unknown[]) => mockProjectFindFirst(...args) },
    auditPrompt: { findFirst: (...args: unknown[]) => mockAuditPromptFindFirst(...args) },
    auditRun: {
      findFirst: (...args: unknown[]) => mockAuditRunFindFirst(...args),
      findUnique: async () => ({ phasePlan: null }),
      update: (...args: unknown[]) => mockAuditRunUpdate(...args),
      updateMany: (...args: unknown[]) => mockAuditRunUpdateMany(...args),
    },
    auditResult: {
      findMany: (...args: unknown[]) => mockAuditResultFindMany(...args),
      create: (...args: unknown[]) => mockAuditResultCreate(...args),
      findFirst: (...args: unknown[]) => mockAuditResultFindFirst(...args),
      deleteMany: (...args: unknown[]) => mockAuditResultDeleteMany(...args),
      updateMany: (...args: unknown[]) => mockAuditResultUpdateMany(...args),
    },
    finding: {
      deleteMany: (...args: unknown[]) => mockFindingDeleteMany(...args),
      createMany: (...args: unknown[]) => mockFindingCreateMany(...args),
      groupBy: (...args: unknown[]) => mockFindingGroupBy(...args),
      updateMany: (...args: unknown[]) => mockFindingUpdateMany(...args),
    },
  },
}));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...args: unknown[]) => mockResolveAuditBackend(...args),
}));

vi.mock("@/lib/audit/codex-cli-client", () => ({
  sendPromptViaCodexCli: (...args: unknown[]) => mockSendPromptViaCodexCli(...args),
}));

vi.mock("@/lib/audit/parser", () => ({
  parseAuditResult: (...args: unknown[]) => mockParseAuditResult(...args),
}));

vi.mock("@/lib/audit/static-analyzers", () => ({
  findingsForDomain: () => [],
  persistStaticFindingsForResult: (...args: unknown[]) =>
    mockPersistStaticFindingsForResult(...args),
  renderStaticAnalyzerEvidence: () => "",
  runStaticAnalyzers: (...args: unknown[]) => mockRunStaticAnalyzers(...args),
}));

vi.mock("@/lib/audit/refinement", () => ({
  refineAuditRun: (...args: unknown[]) => mockRefineAuditRun(...args),
}));

vi.mock("@/lib/audit/prompt-sanitizer", () => ({
  prepareAuditPromptContent: (value: string) => value,
}));

vi.mock("@/lib/audit/graph/fresh", () => ({
  ensureGraphFresh: vi.fn(),
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_GRAPH_INDEXING_ENABLED: false,
    AUDIT_DOMAIN_MATCH_ENABLED: true,
  }),
}));

vi.mock("@/lib/usage/record", () => ({
  recordUsage: (...args: unknown[]) => mockRecordUsage(...args),
}));

// A single-domain re-run on a filesystem project reads the working
// copy, so the copy must be refreshed from the source before the CLI runs.
vi.mock("@/lib/repo/fs-working-copy", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/repo/fs-working-copy")>();
  return {
    ...original,
    materializeFsWorkingCopy: (...args: unknown[]) => mockMaterializeFsWorkingCopy(...args),
  };
});

vi.mock("@/lib/github/credentials", () => ({
  getCredentialForProject: (...args: unknown[]) => mockGetCredentialForProject(...args),
}));

vi.mock("@/lib/github/repo-manager", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/github/repo-manager")>();
  return { ...original, fetchProjectBranch: (...args: unknown[]) => mockFetchLatest(...args) };
});

import { AuditDomain } from "@/generated/prisma";
import { runSingleDomain } from "@/lib/audit/runner";
import { RemoteBranchNotFoundError } from "@/lib/github/errors";
import { FsWorkingCopyError } from "@/lib/repo/fs-working-copy";

// `oldResults` are the domain's live results on the completed run before the
// re-audit. The grade lookup (select.grade) reads the run's live results after it.
function withLiveResults(oldResults: Array<{ id: string }>) {
  mockAuditResultFindMany
    .mockReset()
    .mockImplementation(async (args: { select?: { grade?: boolean } }) =>
      args?.select?.grade
        ? [
            {
              id: "result-1",
              grade: "B",
              gradeRefined: "A-",
              findingsCompleteAt: null,
              createdAt: new Date("2026-06-11T00:00:00Z"),
              auditPrompt: { domain: "SECURITY" },
            },
          ]
        : oldResults
    );
}

describe("runSingleDomain scoped refinement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProjectFindFirst.mockResolvedValue({
      id: "project-1",
      userId: "user-1",
      name: "Project 1",
      repoType: "filesystem",
      repoPath: "/tmp/repo",
      branch: "main",
      useByok: false,
    });
    mockAuditPromptFindFirst.mockResolvedValue({
      id: "prompt-1",
      domain: "SECURITY",
      name: "Security",
      content: "Audit this",
      version: 1,
      promptConfigs: [],
    });
    mockAuditRunFindFirst.mockResolvedValue({
      id: "run-1",
      projectId: "project-1",
      engine: "codex_cli",
      keySource: "managed",
      status: "COMPLETED",
    });
    mockResolveAuditBackend.mockResolvedValue({ engine: "codex_cli" });
    mockRunStaticAnalyzers.mockResolvedValue({});
    mockSendPromptViaCodexCli.mockResolvedValue({
      content: "# Report",
      model: "codex-cli",
      inputTokens: 10,
      outputTokens: 5,
      tokensUsed: 15,
      durationMs: 1000,
    });
    mockParseAuditResult.mockResolvedValue?.({});
    mockParseAuditResult.mockReturnValue({
      grade: "B",
      score: 82,
      findings: [],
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
    });
    withLiveResults([]);
    mockTransaction.mockImplementation(async (write: (tx: typeof transactionClient) => Promise<unknown>) => {
      const result = await write(transactionClient);
      mockTransactionCommitted();
      return result;
    });
    mockAuditResultCreate.mockResolvedValue({ id: "result-1" });
    mockFindingCreateMany.mockImplementation(async ({ data }: { data: unknown[] }) => ({ count: data.length }));
    mockAuditResultMarkComplete.mockResolvedValue({ id: "result-1" });
    mockAuditResultFindFirst
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: "result-1" });
    mockAuditRunUpdate.mockResolvedValue({});
    mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
    mockFindingGroupBy.mockResolvedValue([
      { auditResultId: "result-1", severity: "HIGH", reviewedSeverity: null, _count: { _all: 1 } },
    ]);
    mockRefineAuditRun.mockResolvedValue({ status: "COMPLETED" });
    mockPersistStaticFindingsForResult.mockResolvedValue(0);
    mockRecordUsage.mockResolvedValue({});
    mockMaterializeFsWorkingCopy.mockResolvedValue("/clones/fs/project-1");
    mockAuditResultUpdateMany.mockResolvedValue({ count: 1 });
    mockFindingUpdateMany.mockResolvedValue({ count: 1 });
    mockGetCredentialForProject.mockResolvedValue({ kind: "app", token: "ghs_test" });
    mockFetchLatest.mockResolvedValue(undefined);
  });

  it("a GitHub project fetches its clone and makes no working copy", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "project-1",
      userId: "user-1",
      name: "Project 1",
      repoType: "github_app",
      repoPath: "https://github.com/acme/widgets",
      branch: "main",
      useByok: false,
    });

    await runSingleDomain("project-1", AuditDomain.SECURITY, { engine: "codex_cli" });

    expect(mockFetchLatest).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "project-1", branch: "main" })
    );
    expect(mockMaterializeFsWorkingCopy).not.toHaveBeenCalled();
    expect(mockSendPromptViaCodexCli).toHaveBeenCalled();
  });

  // The report describes the branch the run audited. The project's branch can
  // change later (Project Settings), and a run can name its own (the API).
  describe("the branch of the run", () => {
    const run = {
      id: "run-1",
      projectId: "project-1",
      engine: "codex_cli",
      keySource: "managed",
      status: "COMPLETED",
    };
    const project = {
      id: "project-1",
      userId: "user-1",
      name: "Project 1",
      repoType: "filesystem",
      repoPath: "/tmp/repo",
      branch: "develop",
      useByok: false,
    };

    it.each([
      ["reads the run's branch", "main", "main"],
      ["reads the project's branch when an old run stored none", null, "develop"],
    ])("a filesystem re-audit %s", async (_case, runBranch, expected) => {
      mockProjectFindFirst.mockResolvedValue(project);
      mockAuditRunFindFirst.mockResolvedValue({ ...run, branch: runBranch });

      await runSingleDomain("project-1", AuditDomain.SECURITY, {
        engine: "codex_cli",
        auditRunId: "run-1",
      });

      expect(mockMaterializeFsWorkingCopy).toHaveBeenCalledWith(
        expect.objectContaining({ branch: expected }),
        { signal: undefined }
      );
      expect(mockRunStaticAnalyzers).toHaveBeenCalledWith(
        expect.objectContaining({ branch: expected })
      );
    });

    it("a GitHub re-audit fetches the run's branch", async () => {
      mockProjectFindFirst.mockResolvedValue({
        ...project,
        repoType: "github_app",
        repoPath: "https://github.com/acme/widgets",
      });
      mockAuditRunFindFirst.mockResolvedValue({ ...run, branch: "main" });

      await runSingleDomain("project-1", AuditDomain.SECURITY, {
        engine: "codex_cli",
        auditRunId: "run-1",
      });

      expect(mockFetchLatest).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ branch: "main" })
      );
    });

    it("a deleted branch keeps the domain's old result", async () => {
      withLiveResults([{ id: "old-result" }]);
      mockProjectFindFirst.mockResolvedValue({
        ...project,
        repoType: "github_app",
        repoPath: "https://github.com/acme/widgets",
      });
      mockAuditRunFindFirst.mockResolvedValue({ ...run, branch: "fix/auth" });
      mockFetchLatest.mockRejectedValue(new RemoteBranchNotFoundError("fix/auth"));

      await expect(
        runSingleDomain("project-1", AuditDomain.SECURITY, {
          engine: "codex_cli",
          auditRunId: "run-1",
        })
      ).rejects.toThrow(RemoteBranchNotFoundError);

      expect(mockFindingUpdateMany).not.toHaveBeenCalled();
      expect(mockAuditResultUpdateMany).not.toHaveBeenCalled();
      expect(mockAuditRunUpdateMany).not.toHaveBeenCalled();
      expect(mockSendPromptViaCodexCli).not.toHaveBeenCalled();
    });
  });

  // `completedAt` orders the runs: the latest COMPLETED run gives the project's
  // grade. A re-audit of an older run must not make it the latest.
  describe("the run's completion time", () => {
    const run = {
      id: "run-1",
      projectId: "project-1",
      engine: "codex_cli",
      keySource: "managed",
      status: "COMPLETED",
      branch: "main",
    };
    function withLatest(latestId: string) {
      mockAuditRunFindFirst.mockImplementation(async ({ where }: { where: { id?: string } }) =>
        where.id ? run : { ...run, id: latestId }
      );
    }
    const completionWrite = () =>
      mockAuditRunUpdateMany.mock.calls
        .map(([args]) => args.data)
        .find((data) => data.gradingModel === "ceiling_v1");

    it("an older run keeps its completion time", async () => {
      withLatest("run-2");

      await runSingleDomain("project-1", AuditDomain.SECURITY, {
        engine: "codex_cli",
        auditRunId: "run-1",
      });

      expect(completionWrite()).toBeDefined();
      expect(completionWrite().completedAt).toBeUndefined();
    });

    it("the latest run gets a new completion time, as before", async () => {
      withLatest("run-1");

      await runSingleDomain("project-1", AuditDomain.SECURITY, {
        engine: "codex_cli",
        auditRunId: "run-1",
      });

      expect(completionWrite().completedAt).toBeInstanceOf(Date);
    });

    // `completedAt` orders the runs twice. The latest run on the main branch gives
    // the project's grade. The latest run of a branch is the baseline of its next
    // comparative run. The main branch can change after a run, so two runs of one
    // branch can differ in `offMain`.
    describe("with a newer run on the project", () => {
      type Row = { id: string; offMain: boolean; branch: string | null; completedAt: Date };

      function matches(where: Record<string, unknown>, row: Record<string, unknown>): boolean {
        return Object.entries(where).every(([key, value]) =>
          key === "OR"
            ? (value as Record<string, unknown>[]).some((part) => matches(part, row))
            : row[key] === value
        );
      }

      function serve(rows: Row[], mainBranch: string) {
        mockProjectFindFirst.mockResolvedValue({
          id: "project-1",
          userId: "user-1",
          name: "Project 1",
          repoType: "github_app",
          repoPath: "https://github.com/acme/widgets",
          branch: mainBranch,
          useByok: false,
        });
        const stored = rows
          .map((row) => ({ ...run, deletedAt: null, ...row }))
          .sort((a, b) => b.completedAt.getTime() - a.completedAt.getTime());
        mockAuditRunFindFirst.mockImplementation(
          async ({ where }: { where: Record<string, unknown> }) =>
            stored.find((row) => matches(where, row)) ?? null
        );
      }

      async function reauditOlderRun(
        older: Omit<Row, "id" | "completedAt">,
        newer: Omit<Row, "id" | "completedAt">,
        mainBranch: string
      ) {
        serve(
          [
            { ...older, id: "run-1", completedAt: new Date("2026-11-01T00:00:00Z") },
            { ...newer, id: "run-2", completedAt: new Date("2026-11-02T00:00:00Z") },
          ],
          mainBranch
        );
        await runSingleDomain("project-1", AuditDomain.SECURITY, {
          engine: "codex_cli",
          auditRunId: "run-1",
        });
        expect(completionWrite()).toBeDefined();
        return completionWrite().completedAt;
      }

      it.each([
        [
          "its branch became the main branch",
          { offMain: true, branch: "fix/auth" },
          { offMain: false, branch: "fix/auth" },
          "fix/auth",
        ],
        [
          "its branch became the main branch and the newer run stored no branch",
          { offMain: true, branch: "fix/auth" },
          { offMain: false, branch: null },
          "fix/auth",
        ],
        [
          "its branch is the main branch no more",
          { offMain: false, branch: "main" },
          { offMain: true, branch: "main" },
          "develop",
        ],
        [
          "the newer run gives the project's grade from another branch",
          { offMain: false, branch: "main" },
          { offMain: false, branch: "develop" },
          "develop",
        ],
        [
          "both are on one branch off the main branch",
          { offMain: true, branch: "fix/auth" },
          { offMain: true, branch: "fix/auth" },
          "main",
        ],
      ])("an older run keeps its time: %s", async (_case, older, newer, mainBranch) => {
        expect(await reauditOlderRun(older, newer, mainBranch)).toBeUndefined();
      });

      it.each([
        [
          "the newer run is off the main branch",
          { offMain: false, branch: "main" },
          { offMain: true, branch: "fix/auth" },
        ],
        [
          "the newer run is on the main branch",
          { offMain: true, branch: "fix/auth" },
          { offMain: false, branch: "main" },
        ],
        [
          "the newer run is on another branch off the main branch",
          { offMain: true, branch: "fix/auth" },
          { offMain: true, branch: "fix/ui" },
        ],
      ])("the latest run of its branch gets a new time: %s", async (_case, older, newer) => {
        expect(await reauditOlderRun(older, newer, "main")).toBeInstanceOf(Date);
      });
    });
  });

  it("refreshes the working copy before it retires the domain's old result", async () => {
    withLiveResults([{ id: "old-result" }]);

    await runSingleDomain("project-1", AuditDomain.SECURITY, { engine: "codex_cli" });

    expect(mockFindingUpdateMany).toHaveBeenCalled();
    expect(mockMaterializeFsWorkingCopy.mock.invocationCallOrder[0]).toBeLessThan(
      mockFindingUpdateMany.mock.invocationCallOrder[0]
    );
  });

  it("keeps the domain's old result when the working copy cannot be refreshed", async () => {
    withLiveResults([{ id: "old-result" }]);
    mockMaterializeFsWorkingCopy.mockRejectedValue(
      new FsWorkingCopyError("source_unreadable", "cannot read the source directory /tmp/repo")
    );

    await expect(
      runSingleDomain("project-1", AuditDomain.SECURITY, { engine: "codex_cli" })
    ).rejects.toThrow(FsWorkingCopyError);

    // The completed report keeps the domain: nothing was soft-deleted.
    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
    expect(mockAuditResultUpdateMany).not.toHaveBeenCalled();
    expect(mockSendPromptViaCodexCli).not.toHaveBeenCalled();
  });

  // The project page reads the completed run while a domain re-audits. The old
  // result stays live until the new one is written, so the page never shows the
  // domain empty, and a failed engine call leaves the report as it was.
  it("keeps the domain's old result when the engine call fails", async () => {
    withLiveResults([{ id: "old-result" }]);
    mockSendPromptViaCodexCli.mockRejectedValue(new Error("codex timed out"));

    await expect(
      runSingleDomain("project-1", AuditDomain.SECURITY, { engine: "codex_cli" })
    ).rejects.toThrow("codex timed out");

    expect(mockFindingUpdateMany).not.toHaveBeenCalled();
    expect(mockAuditResultUpdateMany).not.toHaveBeenCalled();
    expect(mockAuditResultCreate).not.toHaveBeenCalled();
  });

  // The engine call already ran (and may have cost money) when the findings
  // write fails, so the call stays on the usage ledger as lost work, with no
  // result id: the result row rolled back with the transaction.
  it("records the engine call as lost work when finding persistence fails", async () => {
    mockPersistStaticFindingsForResult.mockRejectedValueOnce(new Error("static finding write failed"));

    await expect(
      runSingleDomain("project-1", AuditDomain.SECURITY, { engine: "codex_cli" })
    ).rejects.toThrow("static finding write failed");

    expect(mockRecordUsage).toHaveBeenCalledTimes(1);
    const usage = mockRecordUsage.mock.calls[0][0];
    expect(usage).toMatchObject({
      kind: "AUDIT",
      auditRunId: "run-1",
      costUsdOverride: 0,
      metadata: { lostWork: true, reason: "persist_failed", domain: AuditDomain.SECURITY },
    });
    expect(usage).not.toHaveProperty("auditResultId");
  });

  it("retires the old result in the transaction that writes the new one, after the engine call", async () => {
    withLiveResults([{ id: "old-result" }]);

    await runSingleDomain("project-1", AuditDomain.SECURITY, { engine: "codex_cli" });

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockTransaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 60_000 });
    expect(mockSendPromptViaCodexCli.mock.invocationCallOrder[0]).toBeLessThan(
      mockFindingUpdateMany.mock.invocationCallOrder[0]
    );
    expect(mockFindingUpdateMany).toHaveBeenCalledWith({
      where: {
        deletedAt: null,
        auditResult: { auditRunId: "run-1", auditPromptId: "prompt-1", deletedAt: expect.any(Date) },
      },
      data: { deletedAt: expect.any(Date) },
    });
    expect(mockAuditResultUpdateMany).toHaveBeenCalledWith({
      where: { auditRunId: "run-1", auditPromptId: "prompt-1", deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    // The result is retired first. That update waits for a recovery script that
    // holds the row, so its new findings are retired too.
    expect(mockAuditResultUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
      mockFindingUpdateMany.mock.invocationCallOrder[0]
    );
    const retiredAt = mockAuditResultUpdateMany.mock.calls[0][0].data.deletedAt;
    expect(mockFindingUpdateMany.mock.calls[0][0].where.auditResult.deletedAt).toBe(retiredAt);
    expect(mockPersistStaticFindingsForResult).toHaveBeenCalledWith(
      "result-1", [], transactionClient,
    );
    expect(mockAuditResultMarkComplete).toHaveBeenCalledWith({
      where: { id: "result-1" },
      data: { findingsCompleteAt: expect.any(Date) },
      select: { id: true, findingsCompleteAt: true },
    });
    // The result rows carry the raw markdown and tool calls; the runner needs the id only.
    expect(mockAuditResultCreate).toHaveBeenCalledWith(
      expect.objectContaining({ select: { id: true } }),
    );
    expect(mockPersistStaticFindingsForResult.mock.invocationCallOrder[0]).toBeLessThan(
      mockAuditResultMarkComplete.mock.invocationCallOrder[0],
    );
    expect(mockTransactionCommitted.mock.invocationCallOrder[0]).toBeLessThan(
      mockRecordUsage.mock.invocationCallOrder[0],
    );
    expect(mockRecordUsage).toHaveBeenCalledWith(expect.objectContaining({
      auditResultId: "result-1", kind: "AUDIT",
    }));
    // The new result's findings hang off the id the transaction returned.
    expect(mockRefineAuditRun).toHaveBeenCalledWith("run-1", {
      scopeAuditResultId: "result-1",
      selection: { engine: "codex_cli", engineModel: "@default", keySource: "managed" },
    });
  });

  it("refreshes the filesystem working copy before the CLI reads it", async () => {
    await runSingleDomain("project-1", AuditDomain.SECURITY, {
      engine: "codex_cli",
    });

    expect(mockMaterializeFsWorkingCopy).toHaveBeenCalledWith({
      projectId: "project-1",
      sourcePath: "/tmp/repo",
      branch: "main",
    }, { signal: undefined });
    expect(mockSendPromptViaCodexCli).toHaveBeenCalled();
    expect(mockMaterializeFsWorkingCopy.mock.invocationCallOrder[0]).toBeLessThan(
      mockSendPromptViaCodexCli.mock.invocationCallOrder[0]
    );
  });

  // The domain page shows the re-audit's steps from these calls.
  it("reports each phase before its work starts, in order", async () => {
    const onPhase = vi.fn().mockResolvedValue(undefined);

    await runSingleDomain("project-1", AuditDomain.SECURITY, {
      engine: "codex_cli",
      onPhase,
    });

    expect(onPhase.mock.calls.map(([phase]) => phase)).toEqual([
      "preparing",
      "auditing",
      "checking",
      "scoring",
    ]);
    const [preparing, auditing, checking, scoring] = onPhase.mock.invocationCallOrder;
    const firstCall = (mock: { mock: { invocationCallOrder: number[] } }) =>
      mock.mock.invocationCallOrder[0];
    const lastCall = (mock: { mock: { invocationCallOrder: number[] } }) =>
      mock.mock.invocationCallOrder.at(-1)!;
    expect(preparing).toBeLessThan(firstCall(mockMaterializeFsWorkingCopy));
    expect(auditing).toBeGreaterThan(firstCall(mockRunStaticAnalyzers));
    expect(auditing).toBeLessThan(firstCall(mockSendPromptViaCodexCli));
    expect(checking).toBeGreaterThan(firstCall(mockAuditResultCreate));
    expect(checking).toBeLessThan(firstCall(mockRefineAuditRun));
    expect(scoring).toBeGreaterThan(firstCall(mockRefineAuditRun));
    expect(scoring).toBeLessThan(lastCall(mockAuditRunUpdateMany));
  });

  it("triggers scoped refinement and recomputes canonical overall fields", async () => {
    await runSingleDomain("project-1", AuditDomain.SECURITY, {
      engine: "codex_cli",
    });

    expect(mockRefineAuditRun).toHaveBeenCalledWith("run-1", {
      scopeAuditResultId: "result-1",
      selection: { engine: "codex_cli", engineModel: "@default", keySource: "managed" },
    });
    // Canonical overall fields are written via updateAuditRunCanonicalFields →
    // updateMany guarded against CANCELED/FAILED (but NOT COMPLETED, so a scoped
    // rescan of a done run still persists).
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "run-1",
          status: { notIn: expect.arrayContaining(["CANCELED", "FAILED"]) },
        },
        data: expect.objectContaining({
          overallGradeRefined: "A",
          overallCleanupEffort: "XS",
          gradingModel: "ceiling_v1",
          status: "COMPLETED",
        }),
      })
    );
  });
});
