import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@/generated/prisma";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectFindUnique = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunCreate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
const mockComputeRunEstimate = vi.hoisted(() => vi.fn());
const mockFindingCount = vi.hoisted(() => vi.fn());
// derivePhase asks projectNeedsPromptGeneration
// (coverage check) instead of reading Project.promptGenerationStatus.
// Default false — this file's project mocks are always "COMPLETED"/fully
// ready.
const mockProjectNeedsPromptGeneration = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/prompt-generator", () => ({
  projectNeedsPromptGeneration: (...a: unknown[]) =>
    mockProjectNeedsPromptGeneration(...a),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    // allocateRunNumber issues an atomic UPDATE … RETURNING via $queryRaw.
    $queryRaw: async () => [{ runNumber: 1 }],
    $transaction(write: (tx: unknown) => unknown) { return write(this); },
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      findUnique: (...a: unknown[]) => mockProjectFindUnique(...a),
    },
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
      findMany: async () => [],
      create: (...a: unknown[]) => mockAuditRunCreate(...a),
      update: (...a: unknown[]) => mockAuditRunUpdate(...a),
    },
    finding: {
      count: (...a: unknown[]) => mockFindingCount(...a),
    },
    apiUsage: {
      aggregate: (...a: unknown[]) => mockApiUsageAggregate(...a),
    },
  },
}));

const mockAuditQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: mockAuditQueueAdd }),
}));
vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => ({ add: vi.fn().mockResolvedValue({}) }),
}));
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: vi.fn().mockResolvedValue({}) }),
}));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: vi.fn().mockResolvedValue({}) }),
}));
vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...a: unknown[]) => mockResolveAuditBackend(...a),
}));

vi.mock("@/lib/usage/run-estimate", () => ({
  computeRunEstimate: (...a: unknown[]) => mockComputeRunEstimate(...a),
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_GRAPH_INDEXING_ENABLED: false,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
  }),
}));

// The launch checks a named branch on GitHub before it creates the run.
vi.mock("@/lib/github/credentials", () => ({
  getCredentialForProject: async () => ({ kind: "pat", token: "ghp_test" }),
}));
// The GitHub access check is not under test here: it confirms every project.
vi.mock("@/lib/github/repo-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/repo-access")>()),
  checkProjectGithubAccess: async () => ({ ok: true }),
}));
vi.mock("@/lib/github/repo-manager", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github/repo-manager")>()),
  listRemoteBranches: async () => ["main", "feature/x"],
}));

vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLockStrict: vi.fn().mockResolvedValue({ status: "idle" }),
}));

import { POST } from "@/app/api/projects/[id]/runs/route";

const session = { user: { id: "user-1" } };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = (body: object) =>
  new NextRequest("http://localhost/api/projects/p1/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockAuditRunCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "run-new",
    ...data,
  }));
  mockAuditRunUpdate.mockResolvedValue({});
  mockProjectFindFirst.mockResolvedValue({
    id: "p1",
    repoType: "filesystem",
    repoPath: "/tmp/repo",
    repoStatus: "READY",
    promptGenerationStatus: "COMPLETED",
    useByok: false,
  });
  mockResolveAuditBackend.mockResolvedValue({
    engine: "claude_api",
    backend: "claude_api",
    source: "auto",
  });
  mockComputeRunEstimate.mockResolvedValue({
    usdLow: 1,
    usdHigh: 3,
    usdEstimate: 2,
    estimatedTokens: 858_000,
    basis: "model",
    isFirstRun: true,
  });
  mockProjectFindUnique.mockResolvedValue({
    createdAt: new Date(),
    monthlyUsdCap: new Prisma.Decimal("100.00"),
    capOverrideUsd: null,
    capOverrideExpiresAt: null,
  });
  mockApiUsageAggregate.mockResolvedValue({ _sum: { costUsd: null } });
  mockFindingCount.mockResolvedValue(0);
  mockProjectNeedsPromptGeneration.mockReset().mockResolvedValue(false);
});

describe("POST /api/projects/[id]/runs — comparative linkage (opt-in)", () => {
  it("links previousRunId to the latest completed run when comparative:true", async () => {
    // 1st findFirst = active-run check (none), 2nd = latest completed run.
    // A completed previous run is always linked, never downgraded to a
    // standalone run.
    mockAuditRunFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: "run-prev",
    });

    const res = await POST(makeReq({ comparative: true }), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ previousRunId: "run-prev" }),
      })
    );
    expect(mockComputeRunEstimate).toHaveBeenCalledWith("p1", {
      engine: "claude_api",
      comparative: true,
      prevOpenFindingCount: 0,
    });
    // The second findFirst targets COMPLETED runs.
    expect(mockAuditRunFindFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ projectId: "p1", status: "COMPLETED" }),
      })
    );
  });

  it("repeat run with no flag → standalone (previousRunId null, no completed-run lookup)", async () => {
    mockAuditRunFindFirst.mockResolvedValueOnce(null);

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ previousRunId: null }),
      })
    );
    expect(mockComputeRunEstimate).toHaveBeenCalledWith("p1", {
      engine: "claude_api",
      comparative: false,
      prevOpenFindingCount: 0,
    });
    // Only the active-run check ran — no completed-run lookup under opt-in.
    expect(mockAuditRunFindFirst).toHaveBeenCalledTimes(1);
  });

  it("comparative:true but no prior COMPLETED run → standalone (previousRunId null, no error)", async () => {
    mockAuditRunFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    const res = await POST(makeReq({ comparative: true }), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ previousRunId: null }),
      })
    );
  });

  it("stale fromScratch flag is silently ignored (Zod default comparative:false) → standalone", async () => {
    mockAuditRunFindFirst.mockResolvedValueOnce(null);

    const res = await POST(makeReq({ fromScratch: true }), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ previousRunId: null }),
      })
    );
    // Unknown key ignored; no comparative branch entered.
    expect(mockAuditRunFindFirst).toHaveBeenCalledTimes(1);
  });
});

// The report of a run describes one branch. Against another branch, a finding
// can look resolved only because the code is different.
describe("POST /api/projects/[id]/runs — the baseline is on the branch of the run", () => {
  type Where = { status?: unknown; branch?: string; OR?: Array<{ branch: string | null }> };

  // The project's COMPLETED runs, latest first.
  function withCompletedRuns(runs: Array<{ id: string; branch: string | null }>) {
    mockAuditRunFindFirst.mockImplementation(async ({ where }: { where: Where }) => {
      if (where.status !== "COMPLETED") return null;
      return (
        runs.find((run) =>
          where.OR
            ? where.OR.some((condition) => condition.branch === run.branch)
            : where.branch === undefined || where.branch === run.branch
        ) ?? null
      );
    });
  }

  async function linkedRun(body: object = {}) {
    const res = await POST(makeReq({ comparative: true, ...body }), makeCtx("p1"));
    expect(res.status).toBe(201);
    return mockAuditRunCreate.mock.calls[0][0].data.previousRunId;
  }

  beforeEach(() => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_app",
      repoPath: "https://github.com/acme/widgets",
      branch: "main",
      repoStatus: "READY",
      promptGenerationStatus: "COMPLETED",
      useByok: false,
    });
  });

  it("skips a later run on another branch", async () => {
    withCompletedRuns([
      { id: "feature-run", branch: "feature/x" },
      { id: "main-run", branch: "main" },
    ]);

    expect(await linkedRun()).toBe("main-run");
  });

  it("uses the branch that the request names", async () => {
    withCompletedRuns([
      { id: "main-run", branch: "main" },
      { id: "feature-run", branch: "feature/x" },
    ]);

    expect(await linkedRun({ branch: "feature/x" })).toBe("feature-run");
  });

  it("starts a standalone run when the branch has no completed run", async () => {
    withCompletedRuns([
      { id: "main-run", branch: "main" },
      { id: "old-run", branch: null },
    ]);

    expect(await linkedRun({ branch: "feature/x" })).toBeNull();
    expect(mockComputeRunEstimate).toHaveBeenCalledWith(
      "p1",
      expect.objectContaining({ comparative: false, prevOpenFindingCount: 0 })
    );
  });

  it("counts a run with no stored branch as the project's branch", async () => {
    withCompletedRuns([{ id: "old-run", branch: null }]);

    expect(await linkedRun()).toBe("old-run");
  });

  it("takes the run that completed last, like every other surface", async () => {
    withCompletedRuns([{ id: "main-run", branch: "main" }]);

    await linkedRun();

    const lookup = mockAuditRunFindFirst.mock.calls.find(
      ([args]) => args.where.status === "COMPLETED"
    );
    expect(lookup?.[0]).toMatchObject({
      where: { projectId: "p1", deletedAt: null },
      orderBy: { completedAt: "desc" },
    });
  });

  it("a plain folder has no branches, so its latest run is the baseline", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: "/nonexistent/plain-folder",
      branch: "develop",
      repoStatus: "READY",
      promptGenerationStatus: "COMPLETED",
      useByok: false,
    });
    withCompletedRuns([{ id: "folder-run", branch: "main" }]);

    expect(await linkedRun()).toBe("folder-run");
  });
});
