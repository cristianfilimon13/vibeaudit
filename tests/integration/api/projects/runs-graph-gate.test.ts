import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const envState = vi.hoisted(() => ({ enabled: true }));
vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    AUDIT_GRAPH_INDEXING_ENABLED: envState.enabled,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
  }),
}));

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunCreate = vi.hoisted(() => vi.fn());
const mockAuditRunUpdate = vi.hoisted(() => vi.fn());
const mockAuditQueueAdd = vi.hoisted(() => vi.fn());
const mockCloneQueueAdd = vi.hoisted(() => vi.fn());
const mockGraphIndexQueueAdd = vi.hoisted(() => vi.fn());
const mockPromptGenQueueAdd = vi.hoisted(() => vi.fn());
const mockAssertWithinCap = vi.hoisted(() => vi.fn());
const mockComputeRunEstimate = vi.hoisted(() => vi.fn());
// derivePhase asks projectNeedsPromptGeneration
// (coverage check) instead of reading Project.promptGenerationStatus. Every
// case in this file is about graph gating, not prompt coverage, so default
// false throughout (graph checks short-circuit before reaching this gate
// for most of these cases anyway).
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
    project: { findFirst: (...a: unknown[]) => mockProjectFindFirst(...a) },
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
      findMany: async () => [],
      count: vi.fn(),
      create: (...a: unknown[]) => mockAuditRunCreate(...a),
      update: (...a: unknown[]) => mockAuditRunUpdate(...a),
    },
  },
}));

vi.mock("@/lib/queue/audit-queue", () => ({
  getAuditQueue: () => ({ add: (...a: unknown[]) => mockAuditQueueAdd(...a) }),
}));

vi.mock("@/lib/queue/repo-clone-queue", () => ({
  getRepoCloneQueue: () => ({ add: (...a: unknown[]) => mockCloneQueueAdd(...a) }),
}));

vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({
    add: (...a: unknown[]) => mockGraphIndexQueueAdd(...a),
  }),
}));

vi.mock("@/lib/queue/prompt-generation-queue", () => ({
  getPromptGenerationQueue: () => ({
    add: (...a: unknown[]) => mockPromptGenQueueAdd(...a),
  }),
}));

vi.mock("@/lib/usage/enforce", () => ({
  assertWithinCap: (...a: unknown[]) => mockAssertWithinCap(...a),
  estimateJobCost: vi.fn().mockReturnValue({
    plus: () => 0,
  }),
  estimateRunOverheadCost: vi.fn().mockReturnValue(0),
  DEFAULT_AUDIT_DOMAIN_COUNT: 13,
}));

vi.mock("@/lib/usage/run-estimate", () => ({
  computeRunEstimate: (...a: unknown[]) => mockComputeRunEstimate(...a),
}));

vi.mock("@/lib/audit/backend", () => ({
  resolveAuditBackend: vi.fn().mockResolvedValue({ engine: "claude_sdk" }),
}));

vi.mock("@/lib/audit/anthropic-key", () => ({
  hasAnthropicApiKey: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLockStrict: vi.fn().mockResolvedValue({ status: "idle" }),
}));

import { POST } from "@/app/api/projects/[id]/runs/route";

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });

function makeReq(body: object = {}): import("next/server").NextRequest {
  return new Request("http://x/api/projects/p1/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as import("next/server").NextRequest;
}

beforeEach(() => {
  mockGetAuthSession.mockReset();
  mockProjectFindFirst.mockReset();
  mockAuditRunFindFirst.mockReset().mockResolvedValue(null);
  mockAuditRunCreate.mockReset();
  mockAuditRunUpdate.mockReset().mockResolvedValue({});
  mockAuditQueueAdd.mockReset();
  mockCloneQueueAdd.mockReset();
  mockGraphIndexQueueAdd.mockReset();
  mockPromptGenQueueAdd.mockReset();
  mockAssertWithinCap.mockReset();
  mockProjectNeedsPromptGeneration.mockReset().mockResolvedValue(false);
  envState.enabled = true;
  mockAuditRunCreate.mockResolvedValue({ id: "run-1" });
  mockAuditQueueAdd.mockResolvedValue(undefined);
  mockCloneQueueAdd.mockResolvedValue(undefined);
  mockGraphIndexQueueAdd.mockResolvedValue(undefined);
  mockPromptGenQueueAdd.mockResolvedValue(undefined);
  mockAssertWithinCap.mockResolvedValue({ ok: true });
  mockComputeRunEstimate.mockReset().mockResolvedValue({
    usdLow: 1,
    usdHigh: 3,
    usdEstimate: 2,
    estimatedTokens: 858_000,
    basis: "model",
    isFirstRun: true,
  });
});

const session = { user: { id: "u1", isSuperAdmin: false } };

describe("POST /api/projects/[id]/runs — phase derivation (formerly graph status gate)", () => {
  it("repoStatus=INDEXING → creates run in PREPARING_INDEX (no longer 409)", async () => {
    mockGetAuthSession.mockResolvedValue(session);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "u1",
      repoType: "github_pat",
      repoStatus: "INDEXING",
      promptGenerationStatus: null,
      graphIndexError: null,
    });
    const res = await POST(makeReq(), makeCtx("p1"));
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
        auditRunId: "run-1",
        triggeredBy: "post-clone",
        __sig: expect.any(String),
      })
    );
  });

  it("repoStatus=CLONING (github project) → creates run in PREPARING_CLONE", async () => {
    mockGetAuthSession.mockResolvedValue(session);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "u1",
      repoType: "github_pat",
      repoStatus: "CLONING",
      promptGenerationStatus: null,
      graphIndexError: null,
    });
    const res = await POST(makeReq(), makeCtx("p1"));
    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PREPARING_CLONE" }),
      })
    );
  });

  it("repoStatus=FAILED + graphIndexError → retry from CLONE phase (github project)", async () => {
    mockGetAuthSession.mockResolvedValue(session);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "u1",
      repoType: "github_pat",
      repoStatus: "FAILED",
      promptGenerationStatus: null,
      graphIndexError: "boom",
    });
    const res = await POST(makeReq(), makeCtx("p1"));
    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalled();
    expect(mockCloneQueueAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({
        projectId: "p1",
        auditRunId: "run-1",
        __sig: expect.any(String),
      })
    );
  });

  it("READY_NO_GRAPH + prompts COMPLETED → straight to PENDING (audit allowed without graph)", async () => {
    mockGetAuthSession.mockResolvedValue(session);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "u1",
      repoType: "github_pat",
      repoStatus: "READY_NO_GRAPH",
      promptGenerationStatus: "COMPLETED",
      graphIndexError: null,
    });
    const res = await POST(makeReq(), makeCtx("p1"));
    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PENDING" }),
      })
    );
    expect(mockAuditQueueAdd).toHaveBeenCalled();
  });

  it("when graph flag disabled, INDEXING repoStatus still routes through phase detection (no 409)", async () => {
    envState.enabled = false;
    mockGetAuthSession.mockResolvedValue(session);
    // GitHub, not filesystem: a filesystem run always starts at PREPARING_CLONE,
    // before the phase logic reads repoStatus.
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "u1",
      repoType: "github_pat",
      repoStatus: "INDEXING",
      promptGenerationStatus: null,
      graphIndexError: null,
    });
    const res = await POST(makeReq(), makeCtx("p1"));
    expect(res.status).not.toBe(409);
    expect(mockAuditRunCreate).toHaveBeenCalled();
  });

  it("github READY + lastIndexedSha=null + graph enabled → PREPARING_INDEX (not PENDING)", async () => {
    mockGetAuthSession.mockResolvedValue(session);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "u1",
      repoType: "github_pat",
      repoStatus: "READY",
      lastIndexedSha: null,
      promptGenerationStatus: "COMPLETED",
      graphIndexError: null,
    });
    const res = await POST(makeReq(), makeCtx("p1"));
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
        auditRunId: "run-1",
        triggeredBy: "post-clone",
        __sig: expect.any(String),
      })
    );
    expect(mockAuditQueueAdd).not.toHaveBeenCalled();
  });

  // Every filesystem run refreshes its working copy first, whatever
  // the repo status and the graph state.
  it("filesystem project (READY, graph built, prompts COMPLETED) → PREPARING_CLONE, enqueues clone", async () => {
    mockGetAuthSession.mockResolvedValue(session);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "u1",
      repoType: "filesystem",
      repoStatus: "READY",
      lastIndexedSha: "abc123",
      promptGenerationStatus: "COMPLETED",
      graphIndexError: null,
    });
    const res = await POST(makeReq(), makeCtx("p1"));
    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PREPARING_CLONE" }),
      })
    );
    expect(mockCloneQueueAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({ projectId: "p1", auditRunId: "run-1" })
    );
    expect(mockAuditQueueAdd).not.toHaveBeenCalled();
    expect(mockGraphIndexQueueAdd).not.toHaveBeenCalled();
  });

  it("github READY + lastIndexedSha set + prompts COMPLETED → PENDING (regression guard)", async () => {
    mockGetAuthSession.mockResolvedValue(session);
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "u1",
      repoType: "github_pat",
      repoStatus: "READY",
      lastIndexedSha: "abc123",
      promptGenerationStatus: "COMPLETED",
      graphIndexError: null,
    });
    const res = await POST(makeReq(), makeCtx("p1"));
    expect(res.status).toBe(201);
    expect(mockAuditRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PENDING" }),
      })
    );
    expect(mockAuditQueueAdd).toHaveBeenCalled();
    expect(mockGraphIndexQueueAdd).not.toHaveBeenCalled();
  });
});
