import { beforeEach, expect, it, vi } from "vitest";
import { DelayedError, type Job } from "bullmq";

const locks = vi.hoisted(() => ({ acquire: vi.fn() }));
vi.mock("@/lib/queue/project-lock", () => ({ acquireProjectLock: locks.acquire }));
vi.mock("@/lib/audit/project-activity", () => ({ readProjectActivity: async () => null }));
vi.mock("@/lib/logger", () => ({ log: { info: vi.fn(), warn: vi.fn() } }));

import { processProjectJob } from "@/lib/queue/project-work";

beforeEach(() => vi.clearAllMocks());

it("releases a lost owner before deferring even a one-attempt legacy job, then admits redelivery", async () => {
  const controller = new AbortController();
  const release = vi.fn().mockResolvedValue(undefined);
  locks.acquire.mockResolvedValueOnce({ held: true, signal: controller.signal, release });
  const moveToDelayed = vi.fn(async () => { expect(release).toHaveBeenCalledOnce(); });
  const job = { queueName: "prompt-generation", moveToDelayed } as unknown as Job;
  await expect(processProjectJob(job, "token", "project", null, async () => {
    controller.abort(new Error("backend lost"));
    throw new Error("connection closed");
  })).rejects.toBeInstanceOf(DelayedError);
  expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "token");

  locks.acquire.mockResolvedValueOnce({ held: true, signal: new AbortController().signal, release });
  const work = vi.fn().mockResolvedValue(undefined);
  await processProjectJob(job, "token", "project", null, work);
  expect(work).toHaveBeenCalledOnce();
});

it("keeps ordinary failures as failed attempts", async () => {
  locks.acquire.mockResolvedValue({ held: true, signal: new AbortController().signal, release: vi.fn() });
  const moveToDelayed = vi.fn();
  await expect(processProjectJob({ moveToDelayed } as unknown as Job, undefined, "project", null, async () => {
    throw new Error("generation failed");
  })).rejects.toThrow("generation failed");
  expect(moveToDelayed).not.toHaveBeenCalled();
});
