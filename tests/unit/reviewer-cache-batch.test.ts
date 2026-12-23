import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReviewerVerdict } from "@/generated/prisma";

// The reviewer reads all candidate cache keys in ONE mget (not N gets) and
// gates LLM calls behind a single-flight SET NX lock. These tests mock the Redis
// connection and assert: one mget for N keys, model-version mismatch → miss, a Redis
// outage fails open (all misses / all locks granted), and the lock pipeline maps
// "OK" replies to won keys.

const mockMget = vi.hoisted(() => vi.fn());
const mockPipelineSet = vi.hoisted(() => vi.fn());
const mockPipelineDel = vi.hoisted(() => vi.fn());
const mockPipelineExec = vi.hoisted(() => vi.fn());
const mockGetConnection = vi.hoisted(() => vi.fn());

function makePipeline() {
  const p = {
    set: (...a: unknown[]) => {
      mockPipelineSet(...a);
      return p;
    },
    del: (...a: unknown[]) => {
      mockPipelineDel(...a);
      return p;
    },
    exec: () => mockPipelineExec(),
  };
  return p;
}

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => mockGetConnection(),
}));
vi.mock("@/lib/audit/models", () => ({ getQualityModel: () => "sonnet-test" }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  getReviewerCacheKey,
  readReviewerCacheBatch,
  acquireReviewerLocks,
  releaseReviewerLocks,
} from "@/lib/audit/refinement/reviewer/cache";

const value = (model: string) =>
  JSON.stringify({
    verdict: "UNCERTAIN" satisfies ReviewerVerdict,
    reason: "r",
    citation: null,
    reviewedSeverity: null,
    modelVersion: model,
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetConnection.mockReturnValue({
    mget: (...a: unknown[]) => mockMget(...a),
    pipeline: () => makePipeline(),
  });
});

describe("readReviewerCacheBatch", () => {
  it("reads N keys in a single mget and parses model-matching hits", async () => {
    mockMget.mockResolvedValue([value("sonnet-test"), null, value("stale-model")]);

    const map = await readReviewerCacheBatch(["k1", "k2", "k3"]);

    expect(mockMget).toHaveBeenCalledTimes(1);
    expect(mockMget).toHaveBeenCalledWith("k1", "k2", "k3");
    expect(map.get("k1")?.verdict).toBe("UNCERTAIN");
    expect(map.get("k2")).toBeNull(); // absent
    expect(map.get("k3")).toBeNull(); // model-version mismatch → treated as miss
  });

  it("does not serve the verdict of one project to the same finding in another project", async () => {
    const finding = { findingFingerprint: "fp-1", snippetHash: "snippet-hash" };
    const own = getReviewerCacheKey({ projectId: "project-1", ...finding });
    const other = getReviewerCacheKey({ projectId: "project-2", ...finding });
    const stored = new Map([[own, value("sonnet-test")]]);
    mockMget.mockImplementation(async (...keys: string[]) =>
      keys.map((key) => stored.get(key) ?? null)
    );

    expect((await readReviewerCacheBatch([own])).get(own)?.verdict).toBe("UNCERTAIN");
    expect((await readReviewerCacheBatch([other])).get(other)).toBeNull();
  });

  it("returns an empty map without calling Redis for no keys", async () => {
    const map = await readReviewerCacheBatch([]);
    expect(map.size).toBe(0);
    expect(mockMget).not.toHaveBeenCalled();
  });

  it("fails open to all-null on a Redis outage", async () => {
    mockMget.mockRejectedValue(new Error("ECONNREFUSED"));
    const map = await readReviewerCacheBatch(["k1", "k2"]);
    expect(map.get("k1")).toBeNull();
    expect(map.get("k2")).toBeNull();
  });
});

describe("acquireReviewerLocks", () => {
  it("grants only the keys whose SET NX returned OK", async () => {
    // k1 won (OK), k2 lost (null — held by a concurrent run).
    mockPipelineExec.mockResolvedValue([
      [null, "OK"],
      [null, null],
    ]);

    const won = await acquireReviewerLocks(["k1", "k2"]);

    expect(won.has("k1")).toBe(true);
    expect(won.has("k2")).toBe(false);
    // SET NX issued per key with a TTL.
    expect(mockPipelineSet).toHaveBeenCalledWith("k1:lock", "1", "EX", 60, "NX");
    expect(mockPipelineSet).toHaveBeenCalledWith("k2:lock", "1", "EX", 60, "NX");
  });

  it("fails open (grants all keys) on a Redis outage so the run still proceeds", async () => {
    mockPipelineExec.mockRejectedValue(new Error("down"));
    const won = await acquireReviewerLocks(["k1", "k2"]);
    expect(won).toEqual(new Set(["k1", "k2"]));
  });
});

describe("releaseReviewerLocks", () => {
  it("deletes the lock key for each held key", async () => {
    mockPipelineExec.mockResolvedValue([]);
    await releaseReviewerLocks(["k1", "k2"]);
    expect(mockPipelineDel).toHaveBeenCalledWith("k1:lock");
    expect(mockPipelineDel).toHaveBeenCalledWith("k2:lock");
  });
});
