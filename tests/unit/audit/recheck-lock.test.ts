import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The per-run manual-recheck idempotency lock. SET NX PX to acquire,
// owner-checked Lua DEL to release, fail-open if Redis is down (consistent with
// the rate-limit / audit-one-lock policy).

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const mockSet = vi.hoisted(() => vi.fn());
const mockEval = vi.hoisted(() => vi.fn());
vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    set: (...a: unknown[]) => mockSet(...a),
    eval: (...a: unknown[]) => mockEval(...a),
  }),
}));

import {
  acquireRecheckLock,
  RECHECK_LEASE_MARGIN_MS,
  RECHECK_LOCK_TTL_MS,
  RecheckLockLostError,
  releaseRecheckLock,
  startRecheckLockRenewal,
} from "@/lib/audit/recheck-lock";
import { log } from "@/lib/logger";
import { REDIS_TIMEOUT_MS } from "@/lib/with-timeout";

// The shared connection queues commands while Redis is away: they hang.
const neverAnswers = () => new Promise<never>(() => {});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("acquireRecheckLock", () => {
  it("returns a lease and SETs its token with NX + PX when the lock is free", async () => {
    mockSet.mockResolvedValue("OK");

    const before = Date.now();
    const lease = await acquireRecheckLock("run-1");

    expect(lease?.token).toBeTruthy();
    expect(lease!.expiresAt).toBeGreaterThanOrEqual(before + RECHECK_LOCK_TTL_MS);
    expect(lease!.expiresAt).toBeLessThanOrEqual(Date.now() + RECHECK_LOCK_TTL_MS);
    const [key, value, pxFlag, ttl, nxFlag] = mockSet.mock.calls[0];
    expect(key).toBe("recheck:lock:run-1");
    expect(value).toBe(lease!.token);
    expect(pxFlag).toBe("PX");
    expect(ttl).toBe(RECHECK_LOCK_TTL_MS);
    expect(nxFlag).toBe("NX");
  });

  it("returns null when the lock is already held (SET NX returns null)", async () => {
    mockSet.mockResolvedValue(null);

    const lease = await acquireRecheckLock("run-1");

    expect(lease).toBeNull();
  });

  it("fails open (a token that holds no lock) and warns when Redis is unavailable", async () => {
    mockSet.mockRejectedValue(new Error("redis down"));

    const lease = await acquireRecheckLock("run-1");

    expect(lease?.token).toBeTruthy();
    expect(lease?.expiresAt).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      "recheck_lock_redis_unavailable",
      expect.objectContaining({ runId: "run-1", op: "acquire" })
    );
  });

  it("fails open and warns when Redis never answers", async () => {
    vi.useFakeTimers();
    try {
      mockSet.mockReturnValue(neverAnswers());

      const acquired = acquireRecheckLock("run-1");
      await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS);

      expect((await acquired)?.expiresAt).toBeNull();
      expect(log.warn).toHaveBeenCalledWith(
        "recheck_lock_redis_unavailable",
        expect.objectContaining({ runId: "run-1", op: "acquire" })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("generates distinct tokens across calls", async () => {
    mockSet.mockResolvedValue("OK");
    const a = await acquireRecheckLock("run-1");
    const b = await acquireRecheckLock("run-1");
    expect(a!.token).not.toBe(b!.token);
  });
});

describe("releaseRecheckLock", () => {
  it("runs the owner-checked release Lua with the key + token", async () => {
    mockEval.mockResolvedValue(1);

    await releaseRecheckLock("run-1", "tok-123");

    const [script, numKeys, key, token] = mockEval.mock.calls[0];
    expect(typeof script).toBe("string");
    expect(script).toContain("DEL");
    expect(numKeys).toBe(1);
    expect(key).toBe("recheck:lock:run-1");
    expect(token).toBe("tok-123");
  });

  it("fails open (no throw) and warns when Redis is unavailable", async () => {
    mockEval.mockRejectedValue(new Error("redis down"));

    await expect(releaseRecheckLock("run-1", "tok-123")).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      "recheck_lock_redis_unavailable",
      expect.objectContaining({ runId: "run-1", op: "release" })
    );
  });

  // The route awaits the release before it answers.
  it("does not block the caller when Redis never answers", async () => {
    vi.useFakeTimers();
    try {
      mockEval.mockReturnValue(neverAnswers());

      const released = releaseRecheckLock("run-1", "tok-123");
      await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS);

      await expect(released).resolves.toBeUndefined();
      expect(log.warn).toHaveBeenCalledWith(
        "recheck_lock_redis_unavailable",
        expect.objectContaining({ runId: "run-1", op: "release" })
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

// The fetch of a large repository and a bulk re-check both outlive one TTL. The
// lock is renewed while they run, and a lock that is lost stops them.
describe("startRecheckLockRenewal", () => {
  const running: { stop: () => void }[] = [];

  function start(lease: { token: string; expiresAt: number | null }) {
    const renewal = startRecheckLockRenewal("run-1", lease);
    running.push(renewal);
    return renewal;
  }
  const freshLease = () => ({ token: "tok-1", expiresAt: Date.now() + RECHECK_LOCK_TTL_MS });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    running.splice(0).forEach((renewal) => renewal.stop());
    vi.useRealTimers();
  });

  it("keeps the lock past its TTL, owner-checked", async () => {
    mockEval.mockResolvedValue(1);
    const renewal = start(freshLease());

    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(renewal.signal.aborted).toBe(false);
    // More than one renewal per TTL: one failed call must not cost the lock.
    expect(mockEval.mock.calls.length).toBeGreaterThanOrEqual(10);
    const [script, numKeys, key, token, ttl] = mockEval.mock.calls[0];
    expect(script).toContain("GET");
    expect(script).toContain("PEXPIRE");
    expect([numKeys, key, token, ttl]).toEqual([
      1,
      "recheck:lock:run-1",
      "tok-1",
      String(RECHECK_LOCK_TTL_MS),
    ]);
  });

  it("aborts when another re-check owns the lock", async () => {
    mockEval.mockResolvedValue(0);
    const renewal = start(freshLease());

    await vi.advanceTimersByTimeAsync(RECHECK_LOCK_TTL_MS / 2);

    expect(renewal.signal.aborted).toBe(true);
    expect(renewal.signal.reason).toBeInstanceOf(RecheckLockLostError);
  });

  it("a short Redis error does not cost the lock", async () => {
    mockEval.mockRejectedValueOnce(new Error("redis down")).mockResolvedValue(1);
    const renewal = start(freshLease());

    await vi.advanceTimersByTimeAsync(3 * RECHECK_LOCK_TTL_MS);

    expect(renewal.signal.aborted).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      "recheck_lock_redis_unavailable",
      expect.objectContaining({ runId: "run-1", op: "renew" })
    );
  });

  it.each([
    ["rejects", () => mockEval.mockRejectedValue(new Error("redis down"))],
    ["never answers", () => mockEval.mockReturnValue(neverAnswers())],
    // The margin outlasts a verdict transaction: one that commits after it saw the
    // lock held commits before Redis can give the lock to another re-check.
  ])("aborts before the TTL ends when Redis %s", async (_how, arrange) => {
    arrange();
    const renewal = start(freshLease());

    await vi.advanceTimersByTimeAsync(RECHECK_LOCK_TTL_MS - RECHECK_LEASE_MARGIN_MS - 1);
    expect(renewal.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(renewal.signal.aborted).toBe(true);
  });

  it("assertHeld asks Redis now and throws when the lock is gone", async () => {
    mockEval.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    const renewal = start(freshLease());

    await expect(renewal.assertHeld()).resolves.toBeUndefined();
    await expect(renewal.assertHeld()).rejects.toBeInstanceOf(RecheckLockLostError);
    expect(renewal.signal.aborted).toBe(true);
  });

  it("assertHeld does not hang past the TTL on a Redis that never answers", async () => {
    mockEval.mockReturnValue(neverAnswers());
    const renewal = start(freshLease());

    const asserted = expect(renewal.assertHeld()).rejects.toBeInstanceOf(RecheckLockLostError);
    await vi.advanceTimersByTimeAsync(RECHECK_LOCK_TTL_MS);
    await asserted;
  });

  it("stops renewing on stop()", async () => {
    mockEval.mockResolvedValue(1);
    const renewal = start(freshLease());
    renewal.stop();

    await vi.advanceTimersByTimeAsync(2 * RECHECK_LOCK_TTL_MS);

    expect(mockEval).not.toHaveBeenCalled();
    expect(renewal.signal.aborted).toBe(false);
  });

  it("a fail-open token has no lock to renew or to lose", async () => {
    const renewal = start({ token: "tok-1", expiresAt: null });

    await vi.advanceTimersByTimeAsync(2 * RECHECK_LOCK_TTL_MS);

    await expect(renewal.assertHeld()).resolves.toBeUndefined();
    expect(mockEval).not.toHaveBeenCalled();
    expect(renewal.signal.aborted).toBe(false);
  });
});
