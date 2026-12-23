// @vitest-environment node
/**
 * Creating a project starts the same job chain as a run (clone, index, prompts,
 * audit), so POST /api/projects counts against the per-user launch limit. Both
 * routes pass the same scope and the same options, so they share one budget.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const LIMIT_PER_MIN = 7;

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({
    DEFAULT_PROJECT_CAP_USD: undefined,
    AUDIT_AUTO_START_ENABLED: true,
    AUDIT_GRAPH_INDEXING_ENABLED: false,
    AUDIT_REFINEMENT_REVIEWER_BUDGET_USD: 0.5,
    AUDIT_RECONCILE_MATCH_BUDGET_USD: 0.25,
    RATE_LIMIT_AUDIT_TRIGGER_PER_MIN: LIMIT_PER_MIN,
  }),
}));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockEnforceUserRateLimit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: (...a: unknown[]) => mockEnforceUserRateLimit(...a),
}));

// The run route reads the single-domain re-audit lock before the limit.
vi.mock("@/lib/audit/audit-one-lock", () => ({
  readAuditOneLock: vi.fn().mockResolvedValue({ status: "idle" }),
  readAuditOneLockStrict: vi.fn().mockResolvedValue({ status: "idle" }),
}));

const mockProjectCreate = vi.hoisted(() => vi.fn());
const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());
const mockAuditRunCreate = vi.hoisted(() => vi.fn());
const mockTransaction = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      create: (...a: unknown[]) => mockProjectCreate(...a),
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
    },
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
      create: (...a: unknown[]) => mockAuditRunCreate(...a),
    },
    $transaction: (...a: unknown[]) => mockTransaction(...a),
  },
}));

// The filesystem allow-list and the branch check have their own tests; here
// they let a valid filesystem request reach the create.
vi.mock("@/lib/audit/tools/path-guard", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/lib/audit/tools/path-guard")>();
  return {
    ...original,
    assertFilesystemRepoAllowed: vi.fn(async (repoPath: string) => repoPath),
  };
});

vi.mock("@/lib/repo/fs-branches", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/repo/fs-branches")>();
  return { ...original, assertFsSourceBranch: vi.fn(async () => undefined) };
});

const mockEnqueueForPhase = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/enqueue-for-phase", () => ({
  enqueueForPhase: (...a: unknown[]) => mockEnqueueForPhase(...a),
}));

import { tooManyRequests } from "@/lib/api/helpers";
import { POST as createProject } from "@/app/api/projects/route";
import { POST as createRun } from "@/app/api/projects/[id]/runs/route";

const session = { user: { id: "user-1" } };

function projectRequest(body: object) {
  return new NextRequest("http://localhost/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function runRequest(body: object) {
  return new NextRequest("http://localhost/api/projects/p1/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// Auto-start off: the create is the only write, and no engine is resolved.
const filesystemProject = {
  name: "Rate limited",
  repoPath: "/repos/rate-limited",
  repoType: "filesystem",
  branch: "main",
  autoStartFirstAudit: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthSession.mockResolvedValue(session);
  mockEnforceUserRateLimit.mockResolvedValue(tooManyRequests(42));
  mockProjectFindFirst.mockResolvedValue(null);
  mockProjectCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "new-proj-1",
    githubRepoId: null,
    ...data,
  }));
  mockTransaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({
      project: {
        create: (...a: unknown[]) => mockProjectCreate(...a),
        findMany: async () => [],
      },
    })
  );
});

describe("POST /api/projects — per-user launch limit", () => {
  it("answers 429 with Retry-After and creates nothing when the user is over the limit", async () => {
    const response = await createProject(projectRequest(filesystemProject));

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("42");
    expect(mockProjectCreate).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockAuditRunCreate).not.toHaveBeenCalled();
    expect(mockEnqueueForPhase).not.toHaveBeenCalled();
  });

  it("creates the project when the user is under the limit", async () => {
    mockEnforceUserRateLimit.mockResolvedValue(null);

    const response = await createProject(projectRequest(filesystemProject));

    expect(response.status).toBe(201);
    expect(mockProjectCreate).toHaveBeenCalledTimes(1);
    expect(mockEnforceUserRateLimit).toHaveBeenCalledTimes(1);
  });

  it("checks the limit with the audit-trigger scope and the instance per-minute limit", async () => {
    await createProject(projectRequest(filesystemProject));

    expect(mockEnforceUserRateLimit).toHaveBeenCalledTimes(1);
    expect(mockEnforceUserRateLimit).toHaveBeenCalledWith("user-1", "audit-trigger", {
      windowMs: 60_000,
      maxRequests: LIMIT_PER_MIN,
    });
  });

  it("shares one budget with run launches: both routes pass the same key and options", async () => {
    await createProject(projectRequest(filesystemProject));
    const projectCall = mockEnforceUserRateLimit.mock.calls[0];

    mockEnforceUserRateLimit.mockClear();
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      userId: "user-1",
      repoType: "filesystem",
      repoPath: "/repos/rate-limited",
      disconnectedAt: null,
    });
    mockAuditRunFindFirst.mockResolvedValue(null);

    const runResponse = await createRun(runRequest({}), {
      params: Promise.resolve({ id: "p1" }),
    });

    expect(runResponse.status).toBe(429);
    expect(mockEnforceUserRateLimit).toHaveBeenCalledTimes(1);
    expect(projectCall).toEqual(mockEnforceUserRateLimit.mock.calls[0]);
  });

  it("does not check the limit for an anonymous request", async () => {
    mockGetAuthSession.mockResolvedValue(null);

    const response = await createProject(projectRequest(filesystemProject));

    expect(response.status).toBe(401);
    expect(mockEnforceUserRateLimit).not.toHaveBeenCalled();
  });
});
