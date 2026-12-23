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
const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockProjectUpdateMany = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    project: {
      findFirst: (...a: unknown[]) => mockProjectFindFirst(...a),
      update: (...a: unknown[]) => mockProjectUpdate(...a),
      updateMany: (...a: unknown[]) => mockProjectUpdateMany(...a),
    },
  },
}));

import { POST } from "@/app/api/admin/projects/[id]/graph/skip/route";
import * as projectLock from "@/lib/queue/project-lock";
import type { PrismaClient } from "@/generated/prisma";

const makeCtx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  mockGetAuthSession.mockReset();
  mockProjectFindFirst.mockReset();
  mockProjectUpdate.mockReset().mockResolvedValue({});
  mockProjectUpdateMany.mockReset().mockResolvedValue({ count: 1 });
});

describe("POST /api/admin/projects/[id]/graph/skip", () => {
  it("401 without session", async () => {
    mockGetAuthSession.mockResolvedValue(null);
    const res = await POST(new Request("http://x"), makeCtx("p1"));
    expect(res.status).toBe(401);
  });

  it("403 without super-admin", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1", isSuperAdmin: false } });
    const res = await POST(new Request("http://x"), makeCtx("p1"));
    expect(res.status).toBe(403);
  });

  it("returns 409 without changing the project while a clone owns it", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1", isSuperAdmin: true } });
    mockProjectFindFirst.mockResolvedValue({ id: "p1", graphSkipped: false, repoStatus: "CLONING" });
    const release = vi.fn(async () => {});
    const acquire = vi.spyOn(projectLock, "acquireProjectLock").mockResolvedValueOnce({
      held: false, signal: new AbortController().signal, release,
    });
    try {
      const response = await POST(new Request("http://x"), makeCtx("p1"));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: "audit_in_progress" });
      expect(mockProjectUpdateMany).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      acquire.mockRestore();
    }
  });

  it("writes through the lock session and releases it after the write", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1", isSuperAdmin: true } });
    mockProjectFindFirst.mockResolvedValue({ id: "p1", graphSkipped: false, repoStatus: "READY" });
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = { project: { findFirst: mockProjectFindFirst, updateMany } } as unknown as PrismaClient;
    const release = vi.fn(async () => {});
    const acquire = vi.spyOn(projectLock, "acquireProjectLock").mockResolvedValueOnce({
      held: true, db, signal: new AbortController().signal, release,
    });
    try {
      expect((await POST(new Request("http://x"), makeCtx("p1"))).status).toBe(200);
      expect(acquire).toHaveBeenCalledExactlyOnceWith("p1");
      expect(updateMany).toHaveBeenCalledOnce();
      expect(mockProjectUpdateMany).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
      expect(release.mock.invocationCallOrder[0]).toBeGreaterThan(updateMany.mock.invocationCallOrder[0]);
    } finally {
      acquire.mockRestore();
    }
  });

  it("404 when project missing", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1", isSuperAdmin: true } });
    mockProjectFindFirst.mockResolvedValue(null);
    const res = await POST(new Request("http://x"), makeCtx("p1"));
    expect(res.status).toBe(404);
    expect(mockProjectUpdateMany).not.toHaveBeenCalled();
  });

  it("200 with graphSkipped true on first call", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1", isSuperAdmin: true } });
    mockProjectFindFirst.mockResolvedValue({ id: "p1", graphSkipped: false });
    const res = await POST(new Request("http://x"), makeCtx("p1"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.graphSkipped).toBe(true);
    expect(mockProjectUpdateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "p1", deletedAt: null, repoStatus: { not: "INDEXING" } },
      data: { graphSkipped: true, repoStatus: "READY_NO_GRAPH" },
    });
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("returns 404 when the live project disappears before the conditional write", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1", isSuperAdmin: true } });
    mockProjectFindFirst.mockResolvedValueOnce({ id: "p1", graphSkipped: false }).mockResolvedValue(null);
    mockProjectUpdateMany.mockResolvedValue({ count: 0 });
    const res = await POST(new Request("http://x"), makeCtx("p1"));
    expect(res.status).toBe(404);
    expect(await res.json()).not.toHaveProperty("canRetry");
  });

  it("returns 409 when indexing starts after the project lookup", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1", isSuperAdmin: true } });
    mockProjectFindFirst.mockResolvedValue({ id: "p1", graphSkipped: false, repoStatus: "READY" });
    mockProjectUpdateMany.mockResolvedValue({ count: 0 });

    const res = await POST(new Request("http://x"), makeCtx("p1"));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Cannot skip while indexing is in progress — wait for it to finish.",
      canRetry: true,
    });
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("returns 409 while indexing is already in progress", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1", isSuperAdmin: true } });
    mockProjectFindFirst.mockResolvedValue({ id: "p1", graphSkipped: false, repoStatus: "INDEXING" });
    mockProjectUpdateMany.mockResolvedValue({ count: 0 });

    const res = await POST(new Request("http://x"), makeCtx("p1"));

    expect(res.status).toBe(409);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("idempotent — second call returns 200 but skips update", async () => {
    mockGetAuthSession.mockResolvedValue({ user: { id: "u1", isSuperAdmin: true } });
    mockProjectFindFirst.mockResolvedValue({ id: "p1", graphSkipped: true });
    const res = await POST(new Request("http://x"), makeCtx("p1"));
    expect(res.status).toBe(200);
    expect(mockProjectUpdate).not.toHaveBeenCalled();
    expect(mockProjectUpdateMany).not.toHaveBeenCalled();
  });
});
