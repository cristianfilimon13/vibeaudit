import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@/generated/prisma";
import {
  adapterUniqueViolationMeta,
  foreignKnownRequestError,
} from "../../../fixtures/prisma-errors";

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
// The enqueue-failure rollback flips FAILED via transitionRun (conditional updateMany).
const mockAuditRunUpdateMany = vi.hoisted(() => vi.fn());
const mockAuditRunFindUnique = vi.hoisted(() => vi.fn());
const mockApiUsageAggregate = vi.hoisted(() => vi.fn());
const mockFindingCount = vi.hoisted(() => vi.fn());
// derivePhase asks projectNeedsPromptGeneration
// (coverage check) instead of reading Project.promptGenerationStatus.
// Default false — most cases here are about non-prompt phase gating.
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
      updateMany: (...a: unknown[]) => mockAuditRunUpdateMany(...a),
      findUnique: (...a: unknown[]) => mockAuditRunFindUnique(...a),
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
const mockCloneQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockGraphIndexQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockPromptGenQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockResolveAuditBackend = vi.hoisted(() => vi.fn());
const mockComputeRunEstimate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: mockAuditQueueAdd }),
}));

vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => ({ add: mockCloneQueueAdd }),
}));

vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: mockGraphIndexQueueAdd }),
}));

vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({ add: mockPromptGenQueueAdd }),
}));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: (...a: unknown[]) => mockResolveAuditBackend(...a),
}));

vi.mock("@/lib/usage/run-estimate", () => ({
  computeRunEstimate: (...a: unknown[]) => mockComputeRunEstimate(...a),
}));

const envState = vi.hoisted(() => ({ AUDIT_GRAPH_INDEXING_ENABLED: false }));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_GRAPH_INDEXING_ENABLED: envState.AUDIT_GRAPH_INDEXING_ENABLED,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
  }),
}));

vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLockStrict: vi.fn().mockResolvedValue({ status: "idle" }),
}));

import { POST } from "@/app/api/projects/[id]/runs/route";
import { RUN_SLOT_STATUSES } from "@/lib/audit/run-statuses";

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
  envState.AUDIT_GRAPH_INDEXING_ENABLED = false;
  mockGetAuthSession.mockResolvedValue(session);
  mockAuditRunCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "run-new",
    ...data,
  }));
  mockAuditRunUpdate.mockResolvedValue({});
  mockAuditRunUpdateMany.mockResolvedValue({ count: 1 });
  mockProjectNeedsPromptGeneration.mockReset().mockResolvedValue(false);
  // A cloned GitHub project: a filesystem run would always start at
  // PREPARING_CLONE (working copy).
  mockProjectFindFirst.mockResolvedValue({
    id: "p1",
    repoType: "github_pat",
    repoPath: "https://github.com/me/repo.git",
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
});

describe("POST /api/projects/[id]/runs — idempotent on active run", () => {
  it("returns 200 + { existing: true } with the run slug when a PENDING run exists", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      id: "run-active",
      slug: "2026-06-16",
      status: "PENDING",
    });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(200);
    // The slug must come back so the client can jump to the active run.
    expect(await res.json()).toEqual({
      existing: true,
      id: "run-active",
      slug: "2026-06-16",
      status: "PENDING",
    });
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockAuditQueueAdd).not.toHaveBeenCalled();
    expect(mockApiUsageAggregate).not.toHaveBeenCalled();
  });

  it("returns 200 + { existing: true } when a REFINING run exists", async () => {
    mockAuditRunFindFirst.mockResolvedValue({ id: "run-refining", status: "REFINING" });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe("run-refining");
    expect(body.status).toBe("REFINING");
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
  });

  it("returns 200 + { existing: true } when a PREPARING_INDEX run exists (no longer 409)", async () => {
    mockAuditRunFindFirst.mockResolvedValue({
      id: "run-preparing",
      status: "PREPARING_INDEX",
    });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.existing).toBe(true);
    expect(body.id).toBe("run-preparing");
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
  });

  it("queries with the full RUN_SLOT_STATUSES set (preparing + in-flight + awaiting approval)", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);

    await POST(makeReq({}), makeCtx("p1"));

    // A run that waits for checklist approval keeps the slot, so the set the
    // lookup reads must hold it.
    expect(RUN_SLOT_STATUSES).toContain("AWAITING_CHECKLIST_APPROVAL");
    expect(mockAuditRunFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          projectId: "p1",
          deletedAt: null,
          status: { in: [...RUN_SLOT_STATUSES] },
        }),
      })
    );
  });

  it("creates a new PENDING run + enqueues audit when project is fully ready", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PENDING" }),
      })
    );
    expect(mockAuditQueueAdd).toHaveBeenCalledWith(
      "audit-run-new",
      expect.objectContaining({
        auditRunId: "run-new",
        __sig: expect.any(String),
      }),
      { jobId: "run-new" }
    );
  });
});

// The create races another launch. Under @prisma/adapter-pg a P2002 has no
// meta.target (the columns sit in the adapter cause), and in `next dev` the
// error can come from another Prisma runtime copy.
describe("POST /api/projects/[id]/runs — unique-violation races", () => {
  // clearAllMocks keeps queued once-values: drop the ones a case left unread.
  afterEach(() => {
    mockAuditRunFindFirst.mockReset();
  });

  it("hands back the winner when the run slot is taken (error from another Prisma runtime copy)", async () => {
    // The winner waits for checklist approval: the lookup after the race finds
    // it only when its status set holds AWAITING_CHECKLIST_APPROVAL.
    mockAuditRunFindFirst
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async (args: { where: { status: { in: string[] } } }) =>
        args.where.status.in.includes("AWAITING_CHECKLIST_APPROVAL")
          ? { id: "run-winner", slug: "2026-11-25", status: "AWAITING_CHECKLIST_APPROVAL" }
          : null
      );
    mockAuditRunCreate.mockRejectedValueOnce(
      foreignKnownRequestError(
        "P2002",
        adapterUniqueViolationMeta("AuditRun", "audit_runs_one_active_per_project", [
          '"projectId"',
        ])
      )
    );

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      existing: true,
      id: "run-winner",
      slug: "2026-11-25",
      status: "AWAITING_CHECKLIST_APPROVAL",
    });
  });

  it("retries a run-slug race in the driver-adapter shape", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);
    mockAuditRunCreate.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "7",
        meta: adapterUniqueViolationMeta("AuditRun", "audit_runs_projectId_slug_key", [
          '"projectId"',
          "slug",
        ]),
      })
    );

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledTimes(2);
  });
});

describe("POST /api/projects/[id]/runs — phase detection", () => {
  it("creates run in PREPARING_INDEX when a github project is still indexing (graph on)", async () => {
    envState.AUDIT_GRAPH_INDEXING_ENABLED = true;
    mockAuditRunFindFirst.mockResolvedValue(null);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_pat",
      repoPath: "https://github.com/me/repo.git",
      repoStatus: "INDEXING",
      promptGenerationStatus: null,
      useByok: false,
    });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PREPARING_INDEX" }),
      })
    );
    expect(mockGraphIndexQueueAdd).toHaveBeenCalledWith(
      "graph-index",
      expect.objectContaining({
        projectId: "p1",
        auditRunId: "run-new",
        triggeredBy: "post-clone",
        __sig: expect.any(String),
      })
    );
  });

  it("creates run in PREPARING_PROMPTS when prompts not COMPLETED", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);
    // The coverage check stands in for the old
    // promptGenerationStatus !== "COMPLETED" gate.
    mockProjectNeedsPromptGeneration.mockResolvedValueOnce(true);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_pat",
      repoPath: "https://github.com/me/repo.git",
      repoStatus: "READY",
      promptGenerationStatus: "PENDING",
      useByok: false,
    });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PREPARING_PROMPTS" }),
      })
    );
    expect(mockPromptGenQueueAdd).toHaveBeenCalledWith(
      "generate-prompts",
      expect.objectContaining({
        projectId: "p1",
        auditRunId: "run-new",
        __sig: expect.any(String),
      })
    );
  });

  it("creates run in PREPARING_CLONE for a filesystem project, even when everything is ready", async () => {
    envState.AUDIT_GRAPH_INDEXING_ENABLED = true;
    mockAuditRunFindFirst.mockResolvedValue(null);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "filesystem",
      repoPath: "/tmp/repo",
      repoStatus: "READY",
      lastIndexedSha: "abc123",
      promptGenerationStatus: "COMPLETED",
      useByok: false,
    });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PREPARING_CLONE" }),
      })
    );
    expect(mockCloneQueueAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({ projectId: "p1", auditRunId: "run-new" })
    );
    expect(mockAuditQueueAdd).not.toHaveBeenCalled();
  });

  it("creates run in PREPARING_CLONE for github project with repoStatus=PENDING", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_pat",
      repoPath: "https://github.com/me/repo.git",
      repoStatus: "PENDING",
      promptGenerationStatus: null,
      useByok: false,
    });

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PREPARING_CLONE" }),
      })
    );
    expect(mockCloneQueueAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({
        projectId: "p1",
        auditRunId: "run-new",
        __sig: expect.any(String),
      })
    );
  });

  it("on enqueue failure: marks run FAILED with the matching failedPhase", async () => {
    mockAuditRunFindFirst.mockResolvedValue(null);
    mockAuditQueueAdd.mockRejectedValueOnce(new Error("redis down"));

    const res = await POST(makeReq({}), makeCtx("p1"));

    expect(res.status).toBe(500);
    // The rollback goes through transitionRun → conditional updateMany.
    expect(mockAuditRunUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "run-new" }),
        data: expect.objectContaining({
          status: "FAILED",
          failedPhase: "AUDIT",
        }),
      })
    );
  });
});
