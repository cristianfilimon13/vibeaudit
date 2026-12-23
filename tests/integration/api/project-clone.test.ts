import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { foreignKnownRequestError } from "../../fixtures/prisma-errors";

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ RATE_LIMIT_CLONE_PER_MIN: 5 }),
}));

const mockEnforceUserRateLimit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/rate-limit-user", () => ({
  enforceUserRateLimit: (...a: unknown[]) => mockEnforceUserRateLimit(...a),
}));

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockAuditRunFindFirst = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      update: (...a: unknown[]) => mockProjectUpdate(...a),
    },
    auditRun: {
      findFirst: (...a: unknown[]) => mockAuditRunFindFirst(...a),
    },
  },
}));

// The real repo-clone queue module runs on a fake BullMQ queue, so the test
// sees the job options the route sends and the dedup key they hold.
const mockQueueAdd = vi.hoisted(() => vi.fn());
const mockGetDeduplicationJobId = vi.hoisted(() => vi.fn());

vi.mock("bullmq", () => {
  class Queue {
    add(...a: unknown[]) {
      return mockQueueAdd(...a);
    }

    getDeduplicationJobId(...a: unknown[]) {
      return mockGetDeduplicationJobId(...a);
    }
  }
  return { Queue };
});

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({}),
}));

const mockGetCredentialForProject = vi.hoisted(() => vi.fn());

vi.mock("@/lib/github/credentials", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/github/credentials")>();
  return {
    ...original,
    getCredentialForProject: (...a: unknown[]) =>
      mockGetCredentialForProject(...a),
  };
});

// The GitHub access check is mocked; its answer helper is real. Default: the
// access is confirmed.
const mockCheckProjectGithubAccess = vi.hoisted(() => vi.fn());
vi.mock("@/lib/github/repo-access", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/github/repo-access")>();
  return {
    ...original,
    checkProjectGithubAccess: (...a: unknown[]) => mockCheckProjectGithubAccess(...a),
  };
});

import { POST } from "@/app/api/projects/[id]/clone/route";
import { MissingPatError } from "@/lib/github/credentials";
import { tooManyRequests } from "@/lib/api/helpers";

const session = { user: { id: "user-1" } };
const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const makeReq = (id: string) =>
  new NextRequest(`http://localhost/api/projects/${id}/clone`, {
    method: "POST",
  });

const manualCloneOpts = (projectId: string) => ({
  deduplication: { id: `manual-clone:${projectId}` },
});

// The dedup keys the fake queue holds: a job added with a deduplication id
// holds it until the test ends, as a queued or running BullMQ job does.
const heldDedupIds = new Map<string, string>();

type FakeRun = { id: string; projectId: string; status: string; deletedAt: Date | null };
let runs: FakeRun[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  heldDedupIds.clear();
  runs = [];
  mockGetAuthSession.mockResolvedValue(session);
  mockEnforceUserRateLimit.mockResolvedValue(null);
  mockProjectUpdate.mockResolvedValue({});
  mockCheckProjectGithubAccess.mockResolvedValue({ ok: true });
  mockQueueAdd.mockImplementation(
    async (_name: string, _data: unknown, opts?: { deduplication?: { id: string } }) => {
      const dedupId = opts?.deduplication?.id;
      if (dedupId && !heldDedupIds.has(dedupId)) heldDedupIds.set(dedupId, "job-1");
      return { id: "job-1" };
    }
  );
  mockGetDeduplicationJobId.mockImplementation(
    async (id: string) => heldDedupIds.get(id) ?? null
  );
  mockAuditRunFindFirst.mockImplementation(
    async ({
      where,
    }: {
      where: { projectId: string; deletedAt: null; status: { in: string[] } };
    }) =>
      runs.find(
        (run) =>
          run.projectId === where.projectId &&
          run.deletedAt === where.deletedAt &&
          where.status.in.includes(run.status)
      ) ?? null
  );
});

describe("POST /api/projects/[id]/clone — retry", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await POST(makeReq("p1"), makeCtx("p1"));
    expect(res.status).toBe(401);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockEnforceUserRateLimit).not.toHaveBeenCalled();
  });

  it("returns 404 when project not found (multi-tenant isolation)", async () => {
    mockProjectFindFirst.mockResolvedValue(null);
    const res = await POST(makeReq("p1"), makeCtx("p1"));
    expect(res.status).toBe(404);
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("returns 404 for soft-deleted projects", async () => {
    mockProjectFindFirst.mockResolvedValue(null);
    const res = await POST(makeReq("p1"), makeCtx("p1"));
    expect(res.status).toBe(404);

    const findCall = mockProjectFindFirst.mock.calls[0][0];
    expect(findCall.where).toMatchObject({
      id: "p1",
      userId: "user-1",
      deletedAt: null,
    });
  });

  it("returns 400 for filesystem projects", async () => {
    mockProjectFindFirst.mockResolvedValue({ id: "p1", repoType: "filesystem" });
    const res = await POST(makeReq("p1"), makeCtx("p1"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/only available for GitHub/);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("returns 400 when github_pat project has no token", async () => {
    mockProjectFindFirst.mockResolvedValue({ id: "p1", repoType: "github_pat" });
    mockGetCredentialForProject.mockRejectedValue(new MissingPatError("p1"));
    const res = await POST(makeReq("p1"), makeCtx("p1"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/No GitHub token/);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("returns 409 when github_app project is disconnected", async () => {
    mockProjectFindFirst.mockResolvedValue({ id: "p1", repoType: "github_app" });
    mockGetCredentialForProject.mockResolvedValue({
      kind: "disconnected",
      reason: "source_disconnected",
    });
    const res = await POST(makeReq("p1"), makeCtx("p1"));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("source_disconnected");
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("resets repoStatus and enqueues clone for github_pat project", async () => {
    mockProjectFindFirst.mockResolvedValue({ id: "p1", repoType: "github_pat" });
    mockGetCredentialForProject.mockResolvedValue({
      kind: "pat",
      token: "ghp_decrypted",
    });
    const res = await POST(makeReq("p1"), makeCtx("p1"));
    expect(res.status).toBe(200);
    expect(mockProjectUpdate).toHaveBeenCalledWith({
      where: { id: "p1", userId: "user-1", deletedAt: null },
      data: { repoStatus: "PENDING", repoCloneError: null },
    });
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({ projectId: "p1", __sig: expect.any(String) }),
      manualCloneOpts("p1")
    );
    const body = await res.json();
    expect(body.repoStatus).toBe("PENDING");
  });

  it("resets repoStatus and enqueues clone for github_app project", async () => {
    mockProjectFindFirst.mockResolvedValue({ id: "p1", repoType: "github_app" });
    mockGetCredentialForProject.mockResolvedValue({
      kind: "app",
      token: "ghs_inst_token",
      installationId: 42n,
    });
    const res = await POST(makeReq("p1"), makeCtx("p1"));
    expect(res.status).toBe(200);
    expect(mockProjectUpdate).toHaveBeenCalledWith({
      where: { id: "p1", userId: "user-1", deletedAt: null },
      data: { repoStatus: "PENDING", repoCloneError: null },
    });
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "clone",
      expect.objectContaining({ projectId: "p1", __sig: expect.any(String) }),
      manualCloneOpts("p1")
    );
  });
});

describe("POST /api/projects/[id]/clone — one clone per project", () => {
  beforeEach(() => {
    mockProjectFindFirst.mockResolvedValue({ id: "p1", repoType: "github_pat" });
    mockGetCredentialForProject.mockResolvedValue({
      kind: "pat",
      token: "ghp_decrypted",
    });
  });

  it.each(["lookup", "add"])("bounds a stalled manual clone %s", async (op) => {
    const command = op === "lookup" ? mockGetDeduplicationJobId : mockQueueAdd;
    command.mockReturnValueOnce(new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const request = POST(makeReq("p1"), makeCtx("p1"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await request).status).toBe(500);
      expect(mockProjectUpdate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  }, 2_000);

  it("leaves the previous state untouched when enqueue fails", async () => {
    mockQueueAdd.mockRejectedValueOnce(new Error("offline"));
    const response = await POST(makeReq("p1"), makeCtx("p1"));
    expect(response.status).toBe(500);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("uses the recovered project version on the first retry after a clone worker stopped", async () => {
    const recovered = { id: "p1", repoType: "github_pat", updatedAt: new Date(2) };
    mockProjectFindFirst
      .mockResolvedValueOnce({ ...recovered, updatedAt: new Date(1), repoStatus: "CLONING" })
      .mockImplementation(async ({ where }) =>
        where.updatedAt && where.updatedAt !== recovered.updatedAt ? null : recovered
      );

    const response = await POST(makeReq("p1"), makeCtx("p1"));
    expect(response.status).toBe(200);
    expect(mockQueueAdd).toHaveBeenCalledOnce();
  });

  it("does not enqueue when the project changed during admission", async () => {
    const version = new Date();
    mockProjectFindFirst.mockResolvedValueOnce({ id: "p1" })
      .mockResolvedValueOnce({ id: "p1", repoType: "github_pat", updatedAt: version })
      .mockResolvedValueOnce(null);
    const response = await POST(makeReq("p1"), makeCtx("p1"));
    expect(response.status).toBe(409);
    expect(mockProjectFindFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: "p1", userId: "user-1", deletedAt: null, updatedAt: version },
    }));
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("accepts the clone when settings change while the queue accepts the job", async () => {
    const version = new Date("2026-12-18T00:00:00Z");
    let currentVersion = version;
    mockProjectFindFirst.mockResolvedValue({ id: "p1", repoType: "github_pat", updatedAt: version });
    mockQueueAdd.mockImplementationOnce(async () => {
      currentVersion = new Date(version.getTime() + 1);
      return { id: "accepted-job" };
    });
    mockProjectUpdate.mockImplementationOnce(async ({ where }) => {
      if (where.updatedAt && where.updatedAt !== currentVersion) {
        throw foreignKnownRequestError("P2025");
      }
      return {};
    });

    const response = await POST(makeReq("p1"), makeCtx("p1"));

    expect(response.status).toBe(200);
    expect(mockProjectUpdate).toHaveBeenCalledWith({
      where: { id: "p1", userId: "user-1", deletedAt: null },
      data: { repoStatus: "PENDING", repoCloneError: null },
    });
  });

  it("does not revive a project deleted while the queue accepts the clone", async () => {
    mockProjectUpdate.mockRejectedValueOnce(foreignKnownRequestError("P2025"));

    const response = await POST(makeReq("p1"), makeCtx("p1"));

    expect(response.status).toBe(409);
    expect(mockProjectUpdate.mock.calls[0][0].where).toMatchObject({ deletedAt: null });
  });

  it("a second click while the first clone holds the dedup key answers 409 and enqueues nothing", async () => {
    const first = await POST(makeReq("p1"), makeCtx("p1"));
    expect(first.status).toBe(200);

    const second = await POST(makeReq("p1"), makeCtx("p1"));

    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      error: "A clone is already in progress for this project",
      code: "clone_in_progress",
    });
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    expect(mockProjectUpdate).toHaveBeenCalledTimes(1);
    expect(mockGetDeduplicationJobId).toHaveBeenLastCalledWith("manual-clone:p1");
  });

  it("refuses before the credential and the project write while the key is held", async () => {
    heldDedupIds.set("manual-clone:p1", "job-0");

    const res = await POST(makeReq("p1"), makeCtx("p1"));

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("clone_in_progress");
    expect(mockGetCredentialForProject).not.toHaveBeenCalled();
    expect(mockCheckProjectGithubAccess).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it.each(["PREPARING_CLONE", "PREPARING_INDEX", "RUNNING", "AWAITING_CHECKLIST_APPROVAL"])(
    "a run of the project in %s answers 409 and enqueues nothing",
    async (status) => {
      runs = [{ id: "run-1", projectId: "p1", status, deletedAt: null }];

      const res = await POST(makeReq("p1"), makeCtx("p1"));

      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("audit_in_progress");
      expect(mockQueueAdd).not.toHaveBeenCalled();
      expect(mockProjectUpdate).not.toHaveBeenCalled();
    }
  );

  it("a repoStatus left CLONING with no queued job and no preparing run still clones", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoType: "github_pat",
      repoStatus: "CLONING",
    });
    runs = [{ id: "run-old", projectId: "p1", status: "CANCELED", deletedAt: null }];

    const res = await POST(makeReq("p1"), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ repoStatus: "PENDING" });
    expect(mockQueueAdd).toHaveBeenCalledExactlyOnceWith(
      "clone",
      expect.objectContaining({ projectId: "p1" }),
      manualCloneOpts("p1")
    );
  });

  it("enqueues with the project dedup key and no fixed jobId", async () => {
    const res = await POST(makeReq("p1"), makeCtx("p1"));

    expect(res.status).toBe(200);
    const opts = mockQueueAdd.mock.calls[0][2];
    expect(opts).toEqual({ deduplication: { id: "manual-clone:p1" } });
    expect(opts).not.toHaveProperty("jobId");
  });
});

describe("POST /api/projects/[id]/clone — rate limit and order", () => {
  it("limits each user on the repo-clone scope with RATE_LIMIT_CLONE_PER_MIN", async () => {
    mockProjectFindFirst.mockResolvedValue({ id: "p1", repoType: "github_pat" });
    mockGetCredentialForProject.mockResolvedValue({ kind: "pat", token: "ghp_x" });

    const res = await POST(makeReq("p1"), makeCtx("p1"));

    expect(res.status).toBe(200);
    expect(mockEnforceUserRateLimit).toHaveBeenCalledExactlyOnceWith("user-1", "repo-clone", {
      windowMs: 60_000,
      maxRequests: 5,
    });
  });

  it("answers 429 with Retry-After over the limit and touches nothing", async () => {
    mockEnforceUserRateLimit.mockResolvedValue(tooManyRequests(42));
    mockProjectFindFirst.mockResolvedValue({ id: "p1", repoType: "github_pat" });

    const res = await POST(makeReq("p1"), makeCtx("p1"));

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("42");
    expect(mockProjectFindFirst).not.toHaveBeenCalled();
    expect(mockGetDeduplicationJobId).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("looks up the project only after the rate limit: a foreign project answers 404", async () => {
    mockProjectFindFirst.mockResolvedValue(null);

    const res = await POST(makeReq("p-other"), makeCtx("p-other"));

    expect(res.status).toBe(404);
    expect(mockEnforceUserRateLimit.mock.invocationCallOrder[0]).toBeLessThan(
      mockProjectFindFirst.mock.invocationCallOrder[0]
    );
    expect(mockGetDeduplicationJobId).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("a rate-limited request for a foreign project answers 429, not 404", async () => {
    mockEnforceUserRateLimit.mockResolvedValue(tooManyRequests(10));
    mockProjectFindFirst.mockResolvedValue(null);

    const res = await POST(makeReq("p-other"), makeCtx("p-other"));

    expect(res.status).toBe(429);
    expect(mockProjectFindFirst).not.toHaveBeenCalled();
  });

  it("refuses a filesystem project with 400 before the clone guard", async () => {
    mockProjectFindFirst.mockResolvedValue({ id: "p1", repoType: "filesystem" });
    heldDedupIds.set("manual-clone:p1", "job-0");

    const res = await POST(makeReq("p1"), makeCtx("p1"));

    expect(res.status).toBe(400);
    expect(mockGetDeduplicationJobId).not.toHaveBeenCalled();
    expect(mockAuditRunFindFirst).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects/[id]/clone — GitHub access", () => {
  beforeEach(() => {
    mockProjectFindFirst.mockResolvedValue({ id: "p1", repoType: "github_app" });
    mockGetCredentialForProject.mockResolvedValue({
      kind: "app",
      token: "ghs_inst_token",
      installationId: 42n,
    });
  });

  it.each([
    [
      "github_access_lost",
      { code: "github_access_lost", status: 409 },
      409,
      { error: "github_access_lost" },
    ],
    [
      "source_disconnected",
      { code: "source_disconnected", status: 409, reason: "REPO_REMOVED" },
      409,
      { error: "source_disconnected", reason: "REPO_REMOVED" },
    ],
    [
      "github_unavailable",
      { code: "github_unavailable", status: 503 },
      503,
      { error: "github_unavailable" },
    ],
  ])("a %s refusal answers it and enqueues no clone", async (_code, failure, status, body) => {
    mockCheckProjectGithubAccess.mockResolvedValue({ ok: false, failure });

    const res = await POST(makeReq("p1"), makeCtx("p1"));

    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
    expect(mockCheckProjectGithubAccess).toHaveBeenCalledExactlyOnceWith("p1");
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("checks the access before the credential and the enqueue", async () => {
    const res = await POST(makeReq("p1"), makeCtx("p1"));

    expect(res.status).toBe(200);
    const checkOrder = mockCheckProjectGithubAccess.mock.invocationCallOrder[0];
    expect(checkOrder).toBeLessThan(mockGetCredentialForProject.mock.invocationCallOrder[0]);
    expect(checkOrder).toBeLessThan(mockQueueAdd.mock.invocationCallOrder[0]);
  });

  // The path now holds another repository, and the stored repository left the
  // installation: the credential cannot see the path, the check can. The clone
  // answers what the launch and the re-check answer.
  it("answers the access check's code when the credential would refuse with another one", async () => {
    mockCheckProjectGithubAccess.mockResolvedValue({
      ok: false,
      failure: { code: "github_repo_changed", status: 409 },
    });
    mockGetCredentialForProject.mockResolvedValue({
      kind: "disconnected",
      reason: "github_access_lost",
    });

    const res = await POST(makeReq("p1"), makeCtx("p1"));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "github_repo_changed" });
    expect(mockGetCredentialForProject).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("a credential refused after the check passed answers 409 and enqueues no clone", async () => {
    mockGetCredentialForProject.mockResolvedValue({
      kind: "disconnected",
      reason: "github_access_lost",
    });

    const res = await POST(makeReq("p1"), makeCtx("p1"));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "github_access_lost" });
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("an error of the access check answers 500 and enqueues no clone", async () => {
    mockCheckProjectGithubAccess.mockRejectedValue(new Error("database is down"));

    const res = await POST(makeReq("p1"), makeCtx("p1"));

    expect(res.status).toBe(500);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });
});

vi.mock("@/lib/audit/audit-one-lock", () => ({ readAuditOneLockStrict: async () => ({ status: "idle" }) }));
