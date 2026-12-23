import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  session: vi.fn(), owned: vi.fn(), update: vi.fn(), cancel: vi.fn(), transaction: vi.fn(),
  sweep: vi.fn(), warn: vi.fn(), queue: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: f.session }));
vi.mock("@/lib/logger", () => ({ log: { info: vi.fn(), error: vi.fn(), warn: f.warn, apiError: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({
  prisma: { project: { findFirst: f.owned }, $transaction: f.transaction },
}));
vi.mock("@/lib/queue/audit-queue", () => ({ getAuditQueue: () => ({ getJobs: f.queue }) }));
vi.mock("@/lib/queue/graph-index-queue", () => ({ getGraphIndexQueue: () => ({ getJobs: async () => [] }) }));
vi.mock("@/lib/queue/repo-clone-queue", () => ({ getRepoCloneQueue: () => ({ getJobs: async () => [] }) }));
vi.mock("@/lib/queue/prompt-generation-queue", () => ({ getPromptGenerationQueue: () => ({ getJobs: async () => [] }) }));
vi.mock("@/lib/queue/run-jobs", async (original) => {
  const jobs = await original<typeof import("@/lib/queue/run-jobs")>();
  f.sweep.mockImplementation(jobs.removeQueuedJobsForRun);
  return { ...jobs, removeQueuedJobsForRun: f.sweep };
});

import { DELETE } from "@/app/api/projects/[id]/route";

const remove = () => DELETE(new NextRequest("http://localhost/api/projects/p", { method: "DELETE" }), {
  params: Promise.resolve({ id: "p" }),
});

describe("delete cancels only the jobs returned by the committed transaction", () => {
  const tx = { project: { update: f.update }, auditRun: { updateManyAndReturn: f.cancel } };
  beforeEach(() => {
    vi.clearAllMocks();
    f.session.mockResolvedValue({ user: { id: "u" } });
    f.owned.mockResolvedValue({ id: "p" });
    f.cancel.mockResolvedValue([{ id: "r" }]);
    f.queue.mockResolvedValue([]);
    f.transaction.mockImplementation(async (write) => {
      const result = await write(tx);
      expect(f.sweep).not.toHaveBeenCalled();
      return result;
    });
  });

  it("removes waiting jobs after commit, preserving active and unrelated jobs", async () => {
    const jobs = [
      { state: "waiting", data: { auditRunId: "r" }, remove: vi.fn() },
      { state: "active", data: { auditRunId: "r" }, remove: vi.fn() },
      { state: "delayed", data: { auditRunId: "other" }, remove: vi.fn() },
    ];
    f.queue.mockImplementation(async (states: string[]) => jobs.filter(job => states.includes(job.state)));
    expect((await remove()).status).toBe(200);
    expect(f.sweep).toHaveBeenCalledExactlyOnceWith("r");
    expect(jobs.map(job => job.remove.mock.calls.length)).toEqual([1, 0, 0]);
  });

  it("skips cleanup on rollback", async () => {
    f.transaction.mockImplementation(async (write) => {
      await write(tx);
      throw new Error("rollback");
    });
    expect((await remove()).status).toBe(500);
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.sweep).not.toHaveBeenCalled();
  });

  it("skips terminal runs and refuses unowned or unauthenticated requests", async () => {
    f.session.mockResolvedValueOnce(null);
    expect((await remove()).status).toBe(401);
    f.owned.mockResolvedValueOnce(null);
    expect((await remove()).status).toBe(404);
    expect(f.transaction).not.toHaveBeenCalled();
    f.cancel.mockResolvedValue([]);
    expect((await remove()).status).toBe(200);
    expect(f.sweep).not.toHaveBeenCalled();
  });

  it("keeps success on transport or sweep failure and attempts the remaining ids", async () => {
    f.cancel.mockResolvedValue([{ id: "r" }, { id: "s" }]);
    f.sweep.mockRejectedValueOnce(new Error("sweep failed"));
    f.queue.mockRejectedValueOnce(new Error("redis down"));
    expect((await remove()).status).toBe(200);
    expect(f.sweep.mock.calls).toEqual([["r"], ["s"]]);
    expect(f.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ auditRunId: "r" }));
    expect(f.queue).toHaveBeenCalledOnce();
  });
});
