import { describe, it, expect, vi, beforeEach } from "vitest";

// Advisory Redis clone marker. These tests cover the marker
// helpers — set records (projectId, headSha) with a 7-day TTL, check reports
// presence and fails SAFE (false → re-clone) on a Redis outage, and clear removes
// it. The worker reuse decision (marker AND local path present) composes these.

const mockSet = vi.hoisted(() => vi.fn());
const mockExists = vi.hoisted(() => vi.fn());
const mockDel = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    set: (...a: unknown[]) => mockSet(...a),
    exists: (...a: unknown[]) => mockExists(...a),
    del: (...a: unknown[]) => mockDel(...a),
  }),
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  setCloneMarker,
  checkCloneMarker,
  clearCloneMarker,
} from "@/lib/github/repo-manager";

const SEVEN_DAYS = 7 * 24 * 60 * 60;

beforeEach(() => vi.clearAllMocks());

describe("clone marker", () => {
  it("setCloneMarker writes clone:{projectId}:{headSha} with a 7-day TTL", async () => {
    mockSet.mockResolvedValue("OK");
    await setCloneMarker("p1", "sha1");
    expect(mockSet).toHaveBeenCalledWith("clone:p1:sha1", "1", "EX", SEVEN_DAYS);
  });

  it("checkCloneMarker returns true when the marker exists, false when absent", async () => {
    mockExists.mockResolvedValueOnce(1);
    expect(await checkCloneMarker("p1", "sha1")).toBe(true);

    mockExists.mockResolvedValueOnce(0);
    expect(await checkCloneMarker("p1", "sha1")).toBe(false);
  });

  it("checkCloneMarker fails SAFE to false on a Redis outage (so the worker re-clones)", async () => {
    mockExists.mockRejectedValue(new Error("ECONNREFUSED"));
    expect(await checkCloneMarker("p1", "sha1")).toBe(false);
  });

  it("setCloneMarker swallows a Redis outage (best-effort, never blocks the clone)", async () => {
    mockSet.mockRejectedValue(new Error("down"));
    await expect(setCloneMarker("p1", "sha1")).resolves.toBeUndefined();
  });

  it("clearCloneMarker deletes the marker key", async () => {
    mockDel.mockResolvedValue(1);
    await clearCloneMarker("p1", "sha1");
    expect(mockDel).toHaveBeenCalledWith("clone:p1:sha1");
  });
});
