import type { EventEmitter } from "node:events";

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockEval = vi.hoisted(() => vi.fn());
const mockDel = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());
const mockQuitWithinDeadline = vi.hoisted(() => vi.fn());
const mockGetRedisConnection = vi.hoisted(() => vi.fn());
const mockCreateRedisConnection = vi.hoisted(() => vi.fn());
const mocked = vi.hoisted(() => ({
  limiter: null as (EventEmitter & { status: string }) | null,
}));

vi.mock("@/lib/queue/client", async () => {
  const { EventEmitter } = await import("node:events");
  // src/lib/rate-limit.ts opens its own connection, never the shared one.
  const limiter = Object.assign(new EventEmitter(), {
    status: "ready",
    eval: (...args: unknown[]) => mockEval(...args),
    del: (...args: unknown[]) => mockDel(...args),
  });
  mocked.limiter = limiter;
  return {
    getRedisConnection: (...args: unknown[]) => {
      mockGetRedisConnection(...args);
      return { duplicate: () => limiter };
    },
    createRedisConnection: (...args: unknown[]) => {
      mockCreateRedisConnection(...args);
      return limiter;
    },
    quitWithinDeadline: (...args: unknown[]) => mockQuitWithinDeadline(...args),
  };
});

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: mockWarn },
}));

import { clearRateLimit, closeRateLimitConnection, redisRateLimit } from "@/lib/rate-limit";

// Stateful fixed-window simulation mirroring the Lua script (INCR + PEXPIRE on
// first hit). A controllable clock lets us assert window reset deterministically.
function installRedisSimulation() {
  const store = new Map<string, { count: number; expireAt: number }>();
  let clock = 0;
  const advance = (ms: number) => {
    clock += ms;
  };
  mockEval.mockImplementation(
    (_script: string, _numkeys: number, key: string, windowMsStr: string) => {
      const windowMs = Number(windowMsStr);
      const entry = store.get(key);
      if (!entry || entry.expireAt <= clock) {
        store.set(key, { count: 1, expireAt: clock + windowMs });
        return [1, windowMs];
      }
      entry.count++;
      return [entry.count, entry.expireAt - clock];
    }
  );
  return { advance };
}

describe("redisRateLimit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("allows the first request", async () => {
    installRedisSimulation();
    const result = await redisRateLimit("rl:test:allow", {
      windowMs: 60_000,
      maxRequests: 5,
    });
    expect(result.limited).toBe(false);
    expect(result.retryAfterMs).toBe(0);
  });

  it("blocks the N+1th request in the window with a correct retryAfterMs", async () => {
    const { advance } = installRedisSimulation();
    const opts = { windowMs: 30_000, maxRequests: 2 };
    await redisRateLimit("rl:test:block", opts);
    advance(10_000);
    await redisRateLimit("rl:test:block", opts);
    advance(5_000);
    const blocked = await redisRateLimit("rl:test:block", opts);
    expect(blocked.limited).toBe(true);
    // window started at t=0 with TTL 30_000, now at t=15_000 → 15_000 left
    expect(blocked.retryAfterMs).toBe(15_000);
  });

  it("resets after the window expires", async () => {
    const { advance } = installRedisSimulation();
    const opts = { windowMs: 10_000, maxRequests: 1 };
    await redisRateLimit("rl:test:reset", opts);
    const blocked = await redisRateLimit("rl:test:reset", opts);
    expect(blocked.limited).toBe(true);

    advance(11_000);

    const afterReset = await redisRateLimit("rl:test:reset", opts);
    expect(afterReset.limited).toBe(false);
  });

  it("tracks different keys independently", async () => {
    installRedisSimulation();
    const opts = { windowMs: 60_000, maxRequests: 1 };
    await redisRateLimit("rl:test:key-a", opts);
    const resultA = await redisRateLimit("rl:test:key-a", opts);
    const resultB = await redisRateLimit("rl:test:key-b", opts);
    expect(resultA.limited).toBe(true);
    expect(resultB.limited).toBe(false);
  });

  it("runs INCR + PEXPIRE atomically in a single Lua script keyed with the window TTL", async () => {
    installRedisSimulation();
    await redisRateLimit("rl:test:atomic", { windowMs: 45_000, maxRequests: 3 });
    expect(mockEval).toHaveBeenCalledTimes(1);
    const [script, numkeys, key, windowArg] = mockEval.mock.calls[0];
    expect(script).toContain("INCR");
    expect(script).toContain("PEXPIRE");
    expect(numkeys).toBe(1);
    expect(key).toBe("rl:test:atomic");
    expect(windowArg).toBe("45000");
  });

  it("fails open and warns when Redis errors", async () => {
    mockEval.mockRejectedValue(new Error("redis down"));
    const result = await redisRateLimit("rl:test:fail-open", {
      windowMs: 60_000,
      maxRequests: 1,
    });
    expect(result.limited).toBe(false);
    expect(result.retryAfterMs).toBe(0);
    expect(mockWarn).toHaveBeenCalledWith(
      "rate_limit_redis_unavailable",
      expect.objectContaining({ key: "rl:test:fail-open" })
    );
  });
});

// The shared client sets `maxRetriesPerRequest: null` for the BullMQ workers.
// While Redis is down it queues a command and never rejects it, so the
// fail-open path needs a deadline of its own.
const NEVER = () => new Promise<never>(() => undefined);

describe("a Redis command that never answers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fails the limiter open after the deadline", async () => {
    mockEval.mockImplementation(NEVER);
    const pending = redisRateLimit("rl:test:hang", { windowMs: 60_000, maxRequests: 1 });

    await vi.advanceTimersByTimeAsync(500);

    await expect(pending).resolves.toEqual({ limited: false, retryAfterMs: 0 });
    expect(mockWarn).toHaveBeenCalledWith(
      "rate_limit_redis_unavailable",
      expect.objectContaining({ key: "rl:test:hang" })
    );
  });

  it("keeps no waiter after the deadline while the connection is not ready", async () => {
    const limiter = mocked.limiter!;
    limiter.status = "reconnecting";
    try {
      const pending = Array.from({ length: 20 }, () =>
        redisRateLimit("rl:test:wait", { windowMs: 60_000, maxRequests: 1 })
      );

      await vi.advanceTimersByTimeAsync(500);

      const results = await Promise.all(pending);
      expect(results.every((result) => !result.limited)).toBe(true);
      // A long outage with steady traffic must not keep state for each request.
      expect(limiter.listenerCount("ready")).toBe(0);

      limiter.status = "ready";
      limiter.emit("ready");
      await vi.advanceTimersByTimeAsync(0);
      expect(mockEval).not.toHaveBeenCalled();
    } finally {
      limiter.status = "ready";
    }
  });

  it("lets clearRateLimit return after the deadline", async () => {
    mockDel.mockImplementation(NEVER);
    const pending = clearRateLimit("rl:test:hang");

    await vi.advanceTimersByTimeAsync(500);

    // Fail-open, but the caller learns that the count is still there.
    await expect(pending).resolves.toBe(false);
    expect(mockWarn).toHaveBeenCalledWith(
      "rate_limit_redis_unavailable",
      expect.objectContaining({ key: "rl:test:hang" })
    );
  });

  it("reports a cleared count", async () => {
    mockDel.mockResolvedValue(1);

    await expect(clearRateLimit("rl:test:cleared")).resolves.toBe(true);
  });

  it("reports a failed clear when Redis refuses the command", async () => {
    mockDel.mockRejectedValue(new Error("connection refused"));

    await expect(clearRateLimit("rl:test:refused")).resolves.toBe(false);
  });
});

// A CLI that used the limiter must close its connection, or the open socket
// keeps the process running after its work is done.
describe("closeRateLimitConnection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDel.mockResolvedValue(1);
    mockQuitWithinDeadline.mockResolvedValue(undefined);
  });

  it("closes the limiter connection within the deadline once, and a later command opens a new one", async () => {
    await clearRateLimit("rl:test:close");

    await closeRateLimitConnection(2_000);
    await closeRateLimitConnection(2_000);

    expect(mockQuitWithinDeadline).toHaveBeenCalledTimes(1);
    expect(mockQuitWithinDeadline).toHaveBeenCalledWith(mocked.limiter, 2_000);

    await clearRateLimit("rl:test:close");
    expect(mockDel).toHaveBeenCalledTimes(2);
    await closeRateLimitConnection(2_000);
    expect(mockQuitWithinDeadline).toHaveBeenCalledTimes(2);
  });
  // A CLI that only clears a count must not open the shared connection: it
  // has no error listener, so with Redis down it prints ioredis stack traces.
  it("opens its own fail-fast connection, not the shared one", async () => {
    await closeRateLimitConnection(2_000);
    vi.clearAllMocks();

    await clearRateLimit("rl:test:own");
    await closeRateLimitConnection(2_000);

    expect(mockGetRedisConnection).not.toHaveBeenCalled();
    expect(mockCreateRedisConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
        autoResendUnfulfilledCommands: false,
      })
    );
  });
});
