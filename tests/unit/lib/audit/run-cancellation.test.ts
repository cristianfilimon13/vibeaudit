import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The runner has no other way to learn that a run was canceled: the cancel route
 * only writes to Postgres, and the worker reads the status exactly once, when
 * the job starts. This watcher is that missing feedback path.
 */

const mockFindUnique = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: { auditRun: { findUnique: (...args: unknown[]) => mockFindUnique(...args) } },
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { watchRunCancellation } from "@/lib/audit/run-cancellation";

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("watchRunCancellation", () => {
  it("aborts when the run turns terminal while work is in flight", async () => {
    mockFindUnique
      .mockResolvedValueOnce({ status: "RUNNING" })
      .mockResolvedValue({ status: "CANCELED" });

    const watcher = await watchRunCancellation("run-1", { pollMs: 1000 });
    expect(watcher.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);

    expect(watcher.signal.aborted).toBe(true);
    watcher.stop();
  });

  it("aborts on a FAILED run too, not just CANCELED", async () => {
    mockFindUnique
      .mockResolvedValueOnce({ status: "RUNNING" })
      .mockResolvedValue({ status: "FAILED" });

    const watcher = await watchRunCancellation("run-1", { pollMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);

    expect(watcher.signal.aborted).toBe(true);
    watcher.stop();
  });

  it("stays open while the run is healthy", async () => {
    mockFindUnique.mockResolvedValue({ status: "RUNNING" });

    const watcher = await watchRunCancellation("run-1", { pollMs: 1000 });
    await vi.advanceTimersByTimeAsync(5000);

    expect(watcher.signal.aborted).toBe(false);
    watcher.stop();
  });

  it("stops polling after stop()", async () => {
    mockFindUnique.mockResolvedValue({ status: "RUNNING" });

    const watcher = await watchRunCancellation("run-1", { pollMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    const callsBeforeStop = mockFindUnique.mock.calls.length;

    watcher.stop();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mockFindUnique.mock.calls.length).toBe(callsBeforeStop);
  });

  it("keeps the run alive when a poll query fails", async () => {
    // A transient DB blip must not read as "canceled" — that would kill a
    // perfectly healthy audit. Fail open, retry on the next tick.
    mockFindUnique
      .mockResolvedValueOnce({ status: "RUNNING" })
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValue({ status: "RUNNING" });

    const watcher = await watchRunCancellation("run-1", { pollMs: 1000 });
    await vi.advanceTimersByTimeAsync(3000);

    expect(watcher.signal.aborted).toBe(false);
    watcher.stop();
  });

  it("is already aborted when the run is terminal before the first tick", async () => {
    mockFindUnique.mockResolvedValue({ status: "CANCELED" });

    const watcher = await watchRunCancellation("run-1", { pollMs: 1000 });

    expect(watcher.signal.aborted).toBe(true);
    watcher.stop();
  });
});
