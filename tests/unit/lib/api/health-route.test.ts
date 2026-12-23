import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const mockQueryRaw = vi.hoisted(() => vi.fn());
const mockPing = vi.hoisted(() => vi.fn());
const mockError = vi.hoisted(() => vi.fn());

const mockGetRedisConnection = vi.hoisted(() =>
  vi.fn(() => ({ ping: () => mockPing() }))
);

vi.mock("@/lib/prisma", () => ({
  prisma: { $queryRaw: (...args: unknown[]) => mockQueryRaw(...args) },
}));
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => mockGetRedisConnection(),
}));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: mockError, debug: vi.fn(), warn: vi.fn() },
}));

type HealthRoute = typeof import("@/app/api/health/route");

const req = (url: string) => new NextRequest(new URL(url, "http://localhost"));

// How long the route keeps a readiness result.
const READINESS_CACHE_MS = 1_000;
// How long one readiness check may wait for the database or Redis.
const READINESS_TIMEOUT_MS = 2_000;

// The readiness result lives in module memory. A fresh module per test starts
// every test with an empty cache.
let GET: HealthRoute["GET"];

describe("GET /api/health", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    ({ GET } = await import("@/app/api/health/route"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns 200 liveness without touching DB or Redis", async () => {
    const res = await GET(req("/api/health"));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ status: "ok" });
    expect(mockQueryRaw).not.toHaveBeenCalled();
    expect(mockPing).not.toHaveBeenCalled();
  });

  it("returns 200 ready when DB and Redis are both up", async () => {
    mockQueryRaw.mockResolvedValue([{ "?column?": 1 }]);
    mockPing.mockResolvedValue("PONG");

    const res = await GET(req("/api/health?ready=1"));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      status: "ready",
      db: "ok",
      redis: "ok",
    });
  });

  it("returns 503 degraded when the DB is unreachable", async () => {
    mockQueryRaw.mockRejectedValue(new Error("connection refused"));
    mockPing.mockResolvedValue("PONG");

    const res = await GET(req("/api/health?ready=1"));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ status: "degraded", db: "error", redis: "ok" });
    // Never leak the raw error message in the response body.
    expect(JSON.stringify(body)).not.toContain("connection refused");
    expect(mockError).toHaveBeenCalledWith(
      "health_check_degraded",
      expect.objectContaining({ db: "error", redis: "ok" })
    );
  });

  it("returns 503 degraded when Redis is unreachable", async () => {
    mockQueryRaw.mockResolvedValue([{ "?column?": 1 }]);
    mockPing.mockRejectedValue(new Error("redis down"));

    const res = await GET(req("/api/health?ready=1"));
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({
      status: "degraded",
      db: "ok",
      redis: "error",
    });
  });

  describe("readiness cache", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      mockQueryRaw.mockResolvedValue([{ "?column?": 1 }]);
      mockPing.mockResolvedValue("PONG");
    });

    it("runs one SELECT and one PING for two requests in the same second", async () => {
      const first = await GET(req("/api/health?ready=1"));
      vi.advanceTimersByTime(READINESS_CACHE_MS - 1);
      const second = await GET(req("/api/health?ready=1"));

      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      expect(mockPing).toHaveBeenCalledTimes(1);
      expect(second.status).toBe(first.status);
      await expect(second.json()).resolves.toEqual(await first.json());
    });

    it("shares one check between two requests that arrive together", async () => {
      const [first, second] = await Promise.all([
        GET(req("/api/health?ready=1")),
        GET(req("/api/health?ready=1")),
      ]);

      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      expect(mockPing).toHaveBeenCalledTimes(1);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
    });

    it("checks again once the second has passed", async () => {
      await GET(req("/api/health?ready=1"));
      vi.advanceTimersByTime(READINESS_CACHE_MS);
      mockPing.mockRejectedValue(new Error("redis down"));

      const res = await GET(req("/api/health?ready=1"));

      expect(mockQueryRaw).toHaveBeenCalledTimes(2);
      expect(mockPing).toHaveBeenCalledTimes(2);
      expect(res.status).toBe(503);
    });

    it("keeps a failed check for one second too, and logs it once", async () => {
      mockQueryRaw.mockRejectedValue(new Error("connection refused"));

      const first = await GET(req("/api/health?ready=1"));
      vi.advanceTimersByTime(READINESS_CACHE_MS - 1);
      mockQueryRaw.mockResolvedValue([{ "?column?": 1 }]);
      const second = await GET(req("/api/health?ready=1"));

      expect(first.status).toBe(503);
      expect(second.status).toBe(503);
      await expect(second.json()).resolves.toEqual({
        status: "degraded",
        db: "error",
        redis: "ok",
      });
      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      expect(mockPing).toHaveBeenCalledTimes(1);
      expect(mockError).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      const recovered = await GET(req("/api/health?ready=1"));

      expect(recovered.status).toBe(200);
      expect(mockQueryRaw).toHaveBeenCalledTimes(2);
    });

    // A probe can throw before it returns a promise: opening the Redis
    // connection reads the CA file. That is a failed check like any other, so
    // it is cached too: a public `?ready=1` flood never runs one query each.
    it("counts a probe that throws at once as an error, and keeps it for one second", async () => {
      mockPing.mockImplementationOnce(() => {
        throw new Error("no connection");
      });

      const first = await GET(req("/api/health?ready=1"));
      vi.advanceTimersByTime(READINESS_CACHE_MS - 1);
      const second = await GET(req("/api/health?ready=1"));

      expect(first.status).toBe(503);
      await expect(second.json()).resolves.toEqual({
        status: "degraded",
        db: "ok",
        redis: "error",
      });
      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      expect(mockPing).toHaveBeenCalledTimes(1);
    });

    it("leaves no unhandled rejection when the Redis connection cannot open and the database fails", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        mockQueryRaw.mockRejectedValue(new Error("db down"));
        mockGetRedisConnection.mockImplementationOnce(() => {
          throw new Error("ENOENT: no such file or directory");
        });

        const res = await GET(req("/api/health?ready=1"));
        vi.useRealTimers();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(res.status).toBe(503);
        await expect(res.json()).resolves.toEqual({
          status: "degraded",
          db: "error",
          redis: "error",
        });
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });

    // Every probe in flight shares one check. A query that never answers must
    // not hold all of them: the check gives up, reports the stuck part, and is
    // cached like any failure.
    it.each([
      ["the database", "db"],
      ["Redis", "redis"],
    ] as const)(
      "answers 503 when %s does not answer in time, then checks again",
      async (_label, stuck) => {
        const never = () => new Promise<never>(() => {});
        if (stuck === "db") mockQueryRaw.mockImplementationOnce(never);
        else mockPing.mockImplementationOnce(never);

        const first = GET(req("/api/health?ready=1"));
        const second = GET(req("/api/health?ready=1"));
        await vi.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS);

        for (const res of await Promise.all([first, second])) {
          expect(res.status).toBe(503);
          await expect(res.json()).resolves.toEqual({
            status: "degraded",
            db: stuck === "db" ? "error" : "ok",
            redis: stuck === "redis" ? "error" : "ok",
          });
        }
        expect(mockError).toHaveBeenCalledWith(
          "health_check_degraded",
          expect.objectContaining({ [stuck]: "error" })
        );

        await vi.advanceTimersByTimeAsync(READINESS_CACHE_MS);
        const next = await GET(req("/api/health?ready=1"));
        expect(next.status).toBe(200);
      }
    );

    it("never caches liveness and never runs a check for it", async () => {
      await GET(req("/api/health"));
      await GET(req("/api/health"));

      expect(mockQueryRaw).not.toHaveBeenCalled();
      expect(mockPing).not.toHaveBeenCalled();
    });
  });
});
