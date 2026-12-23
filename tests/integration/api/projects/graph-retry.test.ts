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

const mockProjectFindFirst = vi.hoisted(() => vi.fn());
const pending = vi.hoisted(() => vi.fn());
const closeRetry = vi.hoisted(() => vi.fn());
const mockGraphIndexRunCreate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: { findFirst: (...a: unknown[]) => mockProjectFindFirst(...a) },
    graphIndexRun: { findFirst: pending, updateMany: closeRetry, create: (...a: unknown[]) => mockGraphIndexRunCreate(...a) },
  },
}));

const getJob = vi.hoisted(() => vi.fn());
const queueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/queue/graph-index-queue", () => ({
  getGraphIndexQueue: () => ({ add: queueAdd, getJob }),
}));

const activity = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: activity }));
const rate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/rate-limit", () => ({ redisRateLimit: rate }));
import { NextRequest } from "next/server";
import { PATCH } from "@/app/api/projects/[id]/source/route";
import { validateEnv } from "@/lib/env";
import { POST } from "@/app/api/projects/[id]/graph/retry/route";

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  mockGetAuthSession.mockReset();
  mockProjectFindFirst.mockReset();
  mockGraphIndexRunCreate.mockReset();
  queueAdd.mockClear();
  pending.mockReset().mockResolvedValue(null);
  closeRetry.mockReset().mockResolvedValue({ count: 1 });
  activity.mockReset().mockResolvedValue(null);
  rate.mockReset().mockResolvedValue({ limited: false });
  getJob.mockReset();
});

describe("POST /api/projects/[id]/graph/retry", () => {
  it("401 without session", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await POST(new Request("http://x"), makeCtx("p1"));
    expect(res.status).toBe(401);
  });

  it("404 when project missing or not owned", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1" } });
    mockProjectFindFirst.mockResolvedValue(null);
    const res = await POST(new Request("http://x"), makeCtx("p1"));
    expect(res.status).toBe(404);
  });

  it("409 when INDEXING", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1" } });
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoStatus: "INDEXING",
      graphIndexError: null,
    });
    const res = await POST(new Request("http://x"), makeCtx("p1"));
    expect(res.status).toBe(409);
  });

  it("409 when not FAILED and no error stored", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1" } });
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoStatus: "READY",
      graphIndexError: null,
    });
    const res = await POST(new Request("http://x"), makeCtx("p1"));
    expect(res.status).toBe(409);
  });

  it("200 with graphRunId on FAILED + error message", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1" } });
    mockProjectFindFirst.mockResolvedValue({
      id: "p1",
      repoStatus: "FAILED",
      graphIndexError: "boom",
    });
    mockGraphIndexRunCreate.mockResolvedValue({ id: "gr42" });

    const res = await POST(new Request("http://x"), makeCtx("p1"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.graphRunId).toBe("gr42");
    expect(mockGraphIndexRunCreate).toHaveBeenCalledWith({
      data: {
        project: { connect: { id: "p1", userId: "u1", deletedAt: null } },
        status: "PENDING", triggeredBy: "manual-retry",
      },
      select: { id: true },
    });
    expect(queueAdd).toHaveBeenCalledWith(
      "graph-index",
      expect.objectContaining({
        projectId: "p1",
        triggeredBy: "manual-retry",
        graphIndexRunId: "gr42",
        __sig: expect.any(String),
      }),
      { jobId: "graph-retry-gr42" }
    );
  });
});

it("shares the clone budget across source and retry, before any lookup, separately per user", async () => {
  const patch = () => PATCH(new NextRequest("http://localhost/source", { method: "PATCH" }), makeCtx("p1"));
  mockGetAuthSession.mockResolvedValue(null);
  expect((await patch()).status).toBe(401);
  expect(rate).not.toHaveBeenCalled();
  mockGetAuthSession.mockResolvedValue({ user: { id: "u1" } });
  mockProjectFindFirst.mockResolvedValue(null);
  const keys = new Set<string>();
  rate.mockImplementation(async (key) => {
    const limited = keys.has(key);
    keys.add(key);
    return { limited, retryAfterMs: 4100 };
  });
  expect((await patch()).status).toBe(404);
  for (const response of [await POST(new Request("http://x"), makeCtx("p1")), await patch()]) {
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("5");
  }
  expect(mockProjectFindFirst).toHaveBeenCalledOnce();
  expect(mockGraphIndexRunCreate).not.toHaveBeenCalled();
  expect(queueAdd).not.toHaveBeenCalled();
  mockGetAuthSession.mockResolvedValue({ user: { id: "u2" } });
  expect((await POST(new Request("http://x"), makeCtx("p1"))).status).toBe(404);
  expect([...keys]).toEqual(["rl:user:u1:repo-clone", "rl:user:u2:repo-clone"]);
  for (const [, opts] of rate.mock.calls) {
    expect(opts).toEqual({ windowMs: 60_000, maxRequests: validateEnv().RATE_LIMIT_CLONE_PER_MIN });
  }
});

it.each(["run", "audit-one"])("refuses a retry during %s", async (kind) => {
  mockGetAuthSession.mockResolvedValue({ user: { id: "u1" } });
  mockProjectFindFirst.mockResolvedValue({ id: "p1", repoStatus: "FAILED" });
  activity.mockResolvedValue({ kind, auditRunId: "r1" });
  const res = await POST(new Request("http://x"), makeCtx("p1"));
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: "audit_in_progress", auditRunId: "r1" });
  expect(mockGraphIndexRunCreate).not.toHaveBeenCalled();
});

it("keeps a queued retry and closes only a failed new enqueue", async () => {
  mockGetAuthSession.mockResolvedValue({ user: { id: "u1" } });
  mockProjectFindFirst.mockResolvedValue({ id: "p1", repoStatus: "FAILED" });
  pending.mockResolvedValueOnce({ id: "old" });
  getJob.mockResolvedValue({ getState: async () => "waiting" });
  expect((await POST(new Request("http://x"), makeCtx("p1"))).status).toBe(409);
  expect(closeRetry).not.toHaveBeenCalled();
  expect(mockGraphIndexRunCreate).not.toHaveBeenCalled();
  mockGraphIndexRunCreate.mockResolvedValue({ id: "new" });
  queueAdd.mockRejectedValueOnce(new Error("queue offline"));
  expect((await POST(new Request("http://x"), makeCtx("p1"))).status).toBe(500);
  expect(closeRetry).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: "new", projectId: "p1", status: "PENDING" }),
    data: expect.objectContaining({ status: "FAILED" }),
  }));
});

it.each(["lookup", "state", "add"])("bounds a stalled %s while holding a retry reservation", async (op) => {
  mockGetAuthSession.mockResolvedValue({ user: { id: "u1" } });
  mockProjectFindFirst.mockResolvedValue({ id: "p1", repoStatus: "FAILED" });
  mockGraphIndexRunCreate.mockResolvedValue({ id: "new" });
  const stalled = new Promise<never>(() => {});
  if (op !== "add") pending.mockResolvedValueOnce({ id: "old" });
  if (op === "lookup") getJob.mockReturnValueOnce(stalled);
  if (op === "state") getJob.mockResolvedValue({ getState: () => stalled });
  if (op === "add") queueAdd.mockReturnValueOnce(stalled);
  vi.useFakeTimers();
  try {
    const request = POST(new Request("http://x"), makeCtx("p1"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await request).status).toBe(500);
    expect(closeRetry).toHaveBeenCalledTimes(op === "add" ? 1 : 0);
    expect(mockGraphIndexRunCreate).toHaveBeenCalledTimes(op === "add" ? 1 : 0);
  } finally {
    vi.useRealTimers();
  }
}, 2_000);
