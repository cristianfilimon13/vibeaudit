import { describe, it, expect, vi, beforeEach } from "vitest";

// Simulated Redis: SET supports NX + PX semantics so two concurrent acquires
// behave like the real lock (second one fails). `eval` simulates the
// owner-checked compare-and-act Lua scripts (release/renew/mark-failed) by
// JSON-parsing the stored value and matching the token argument. A controllable
// clock drives the elapsed reporting and TTL expiry.
const redisStore = vi.hoisted(
  () => new Map<string, { value: string; expireAt: number }>()
);
const clock = vi.hoisted(() => ({ now: 0 }));
const redisDown = vi.hoisted(() => ({ get: false, getHangs: false, eval: false, evalHangs: false }));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({
    set: async (
      key: string,
      value: string,
      _pxFlag: string,
      ttlMs: number,
      nxFlag?: string
    ) => {
      const existing = redisStore.get(key);
      const live = existing && existing.expireAt > clock.now;
      if (nxFlag === "NX" && live) return null;
      redisStore.set(key, { value, expireAt: clock.now + ttlMs });
      return "OK";
    },
    get: async (key: string) => {
      if (redisDown.get) throw new Error("redis down");
      // The shared connection queues commands while Redis is away: they hang.
      if (redisDown.getHangs) return new Promise<never>(() => {});
      const entry = redisStore.get(key);
      if (!entry || entry.expireAt <= clock.now) return null;
      return entry.value;
    },
    del: async (key: string) => {
      redisStore.delete(key);
      return 1;
    },
    eval: async (script: string, _numkeys: number, key: string, ...argv: string[]) => {
      if (redisDown.evalHangs) return new Promise<never>(() => {});
      if (redisDown.eval) throw new Error("redis down");
      const entry = redisStore.get(key);
      const live = entry && entry.expireAt > clock.now;

      // SET_PHASE_LUA: merge the phase into the owner's live lock, keep the TTL,
      // never touch a failed marker.
      if (script.includes("KEEPTTL")) {
        if (!live) return 0;
        const held = JSON.parse(entry!.value) as { token?: string; error?: string };
        if (held.token !== argv[0] || held.error) return 0;
        entry!.value = JSON.stringify({
          ...held,
          phase: argv[1],
          phaseStartedAt: Number(argv[2]),
        });
        return 1;
      }

      // MARK_FAILED_LUA: merge the failure into the owner's live lock. The
      // marker keeps startedAt, drops the phase and has no TTL: it stays until
      // the next re-audit takes the lock or the user dismisses it.
      if (script.includes("val.failedAt")) {
        if (!live) return 0;
        const held = JSON.parse(entry!.value) as Record<string, unknown>;
        if (held.token !== argv[0]) return 0;
        const { phase: _phase, phaseStartedAt: _phaseStartedAt, ...rest } = held;
        void _phase;
        void _phaseStartedAt;
        entry!.value = JSON.stringify({
          ...rest,
          error: argv[1],
          failedAt: Number(argv[2]),
          runId: argv[3],
        });
        entry!.expireAt = Number.POSITIVE_INFINITY;
        return 1;
      }

      // DISMISS_FAILED_LUA: delete the key only while it holds the failed
      // marker the caller names by its startedAt ("" names a marker with none).
      if (script.includes("DEL") && script.includes("val.error")) {
        if (!live) return 0;
        const held = JSON.parse(entry!.value) as { error?: string; startedAt?: number };
        if (!held.error) return 0;
        const named = argv[0] === undefined || argv[0] === "" ? undefined : Number(argv[0]);
        if (held.startedAt !== named) return 0;
        redisStore.delete(key);
        return 1;
      }

      // ACQUIRE_LUA: take the lock if free or holding a terminal failed marker.
      // The only script that reads the failed marker AND writes a new value.
      if (script.includes("ok and val.error") && script.includes("'SET'")) {
        if (live) {
          let held: { error?: string } | null = null;
          try {
            held = JSON.parse(entry!.value);
          } catch {
            held = null;
          }
          if (!(held && held.error)) return 0; // live auditing lock blocks
        }
        redisStore.set(key, { value: argv[0], expireAt: clock.now + Number(argv[1]) });
        return 1;
      }

      // Owner-checked ops require a live lock carrying our token.
      if (!live) return 0;
      let val: { token?: string; error?: string } | null = null;
      try {
        val = JSON.parse(entry!.value);
      } catch {
        val = null;
      }
      const token = argv[0];
      if (!val || val.token !== token) return 0;

      if (script.includes("PEXPIRE")) {
        // RENEW_LUA: mirrors the script's own guard on a failed marker.
        if (script.includes("not val.error") && val.error) return 0;
        entry!.expireAt = clock.now + Number(argv[1]);
        return 1;
      }
      if (script.includes("SET")) {
        redisStore.set(key, { value: argv[1], expireAt: clock.now + Number(argv[2]) });
        return 1;
      }
      // RELEASE (DEL)
      redisStore.delete(key);
      return 1;
    },
  }),
}));

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ AUDIT_ONE_LOCK_TTL_MS: 900_000 }),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import {
  acquireAuditOneLock,
  AuditOneLockUnreadableError,
  dismissAuditOneFailure,
  markAuditOneLockFailed,
  readAuditOneLock,
  readAuditOneLockStrict,
  releaseAuditOneLock,
  renewAuditOneLock,
  setAuditOneLockPhase,
} from "@/lib/audit/audit-one-lock";
import { AuditDomain } from "@/generated/prisma";
import { REDIS_TIMEOUT_MS } from "@/lib/with-timeout";

const NOW_SPY = vi.spyOn(Date, "now");

beforeEach(() => {
  vi.clearAllMocks();
  redisStore.clear();
  redisDown.get = false;
  redisDown.eval = false;
  redisDown.evalHangs = false;
  redisDown.getHangs = false;
  clock.now = 0;
  NOW_SPY.mockImplementation(() => clock.now);
});

describe("audit-one Redis lock", () => {
  it("does not issue an owner token if Redis never reserved the project", async () => {
    redisDown.eval = true;
    await expect(acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    })).rejects.toThrow();
    expect(redisStore.size).toBe(0);
  });

  it("acquires when idle and blocks a second concurrent acquire (409 path)", async () => {
    const first = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });
    const second = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });
    expect(typeof first).toBe("string");
    expect(second).toBeNull();
  });

  it("reports auditing with elapsed while held, idle once released", async () => {
    const token = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });

    clock.now = 12_000;
    const held = await readAuditOneLock("p1");
    expect(held).toEqual({
      status: "auditing",
      domain: AuditDomain.SECURITY,
      runId: null,
      startedAt: 0,
      elapsed: 12,
      phase: null,
      phaseElapsed: null,
    });

    await releaseAuditOneLock("p1", token!);
    expect(await readAuditOneLock("p1")).toEqual({ status: "idle" });
  });

  it("reports the run it re-scores while held", async () => {
    await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
      runId: "run-1",
    });

    expect(await readAuditOneLock("p1")).toMatchObject({ status: "auditing", runId: "run-1" });
  });

  it("auto-expires after the TTL if the process dies holding the lock", async () => {
    await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });

    clock.now = 900_001; // past AUDIT_ONE_LOCK_TTL_MS
    expect(await readAuditOneLock("p1")).toEqual({ status: "idle" });

    // A new acquire succeeds because the stale lock expired.
    expect(
      await acquireAuditOneLock("p1", {
        domain: AuditDomain.ARCHITECTURE,
        userId: "u2",
      })
    ).toEqual(expect.any(String));
  });

  it("keeps a failed marker past the old 60 s window, with its run and times", async () => {
    clock.now = 1_000;
    const token = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });
    clock.now = 5_000;
    await markAuditOneLockFailed("p1", token!, {
      domain: AuditDomain.SECURITY,
      userId: "u1",
      runId: "run-1",
      error: "boom",
    });

    // A day later, and after a first read, the failure is still there.
    clock.now = 5_000 + 24 * 60 * 60 * 1000;
    const expected = {
      status: "failed",
      domain: AuditDomain.SECURITY,
      error: "boom",
      runId: "run-1",
      startedAt: 1_000,
      failedAt: 5_000,
    };
    expect(await readAuditOneLock("p1")).toEqual(expected);
    expect(await readAuditOneLock("p1")).toEqual(expected);
  });

  // The worker renews the lock on a timer. A renew that lands after the
  // failure must not put a TTL back on the marker: the failure would vanish
  // once the lock TTL ran out.
  it("a late renew never puts a TTL back on a failed marker", async () => {
    clock.now = 1_000;
    const token = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });
    await markAuditOneLockFailed("p1", token!, {
      domain: AuditDomain.SECURITY,
      userId: "u1",
      runId: "run-1",
      error: "boom",
    });

    await renewAuditOneLock("p1", token!);
    clock.now = 1_000 + 900_000 + 1;

    expect(await readAuditOneLock("p1")).toMatchObject({ status: "failed", error: "boom" });
  });

  /** Acquire at `at` (epoch ms) and fail the re-audit. */
  async function failReaudit(at: number, error: string) {
    clock.now = at;
    const token = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });
    await markAuditOneLockFailed("p1", token!, {
      domain: AuditDomain.SECURITY,
      userId: "u1",
      runId: "run-1",
      error,
    });
  }

  it("dismiss removes the failed marker it names", async () => {
    await failReaudit(1_000, "boom");

    expect(await dismissAuditOneFailure("p1", 1_000)).toBe(true);
    expect(await readAuditOneLock("p1")).toEqual({ status: "idle" });
  });

  // Tab 1 shows failure A. Tab 2 re-audits and fails again (B). Tab 1's
  // dismiss of A must not remove B, which nobody has seen yet.
  it("dismiss leaves a newer failure in place", async () => {
    await failReaudit(1_000, "first");
    await failReaudit(2_000, "second");

    expect(await dismissAuditOneFailure("p1", 1_000)).toBe(false);
    expect(await readAuditOneLock("p1")).toMatchObject({
      status: "failed",
      error: "second",
      startedAt: 2_000,
    });
  });

  it("dismiss never removes a live lock", async () => {
    clock.now = 1_000;
    await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });

    expect(await dismissAuditOneFailure("p1", 1_000)).toBe(false);
    expect(await readAuditOneLock("p1")).toMatchObject({ status: "auditing" });
  });

  it("a fresh audit acquires over a failed marker", async () => {
    const token = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });
    await markAuditOneLockFailed("p1", token!, {
      domain: AuditDomain.SECURITY,
      userId: "u1",
      runId: "run-1",
      error: "boom",
    });

    // The failed marker stays until something replaces it. A new audit must not
    // be blocked by it: acquire takes the lock over it.
    clock.now = 5_000;
    const next = await acquireAuditOneLock("p1", {
      domain: AuditDomain.ARCHITECTURE,
      userId: "u2",
    });
    expect(next).toEqual(expect.any(String));
    expect(await readAuditOneLock("p1")).toMatchObject({
      status: "auditing",
      domain: AuditDomain.ARCHITECTURE,
    });
  });

  it("a live auditing lock still blocks acquire", async () => {
    await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });
    expect(
      await acquireAuditOneLock("p1", {
        domain: AuditDomain.ARCHITECTURE,
        userId: "u2",
      })
    ).toBeNull();
  });

  it("release with a foreign token is a no-op (owner check)", async () => {
    await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });

    await releaseAuditOneLock("p1", "not-the-owner");
    // Lock is still held — a fresh acquire fails.
    expect(
      await acquireAuditOneLock("p1", {
        domain: AuditDomain.SECURITY,
        userId: "u2",
      })
    ).toBeNull();
  });

  it("renew extends the TTL only for the owner", async () => {
    const token = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });

    // A foreign token cannot extend the lock.
    clock.now = 800_000;
    await renewAuditOneLock("p1", "not-the-owner");
    clock.now = 950_000; // past the original 900_000 TTL
    expect(await readAuditOneLock("p1")).toEqual({ status: "idle" });

    // Owner renewal keeps a slow audit's lock alive past the original TTL.
    const token2 = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });
    expect(token2).not.toBe(token);
    clock.now = 1_700_000; // 950_000 + 750_000, still within the original TTL
    await renewAuditOneLock("p1", token2!);
    clock.now = 2_000_000; // past the un-renewed expiry (1_850_000), within the renewed one
    expect(await readAuditOneLock("p1")).toMatchObject({ status: "auditing" });
  });

  it("a late release from an overrun run cannot wipe a newer run's lock", async () => {
    // Run 1 acquires, then its lock auto-expires (process overran the TTL).
    const token1 = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });
    clock.now = 900_001;

    // Run 2 acquires a fresh lock.
    const token2 = await acquireAuditOneLock("p1", {
      domain: AuditDomain.ARCHITECTURE,
      userId: "u2",
    });
    expect(token2).toEqual(expect.any(String));

    // Run 1 finally completes and releases — must NOT delete run 2's lock.
    await releaseAuditOneLock("p1", token1!);
    expect(await readAuditOneLock("p1")).toMatchObject({
      status: "auditing",
      domain: AuditDomain.ARCHITECTURE,
    });

    // Run 3 is still blocked because run 2 still holds the lock.
    expect(
      await acquireAuditOneLock("p1", {
        domain: AuditDomain.PERFORMANCE,
        userId: "u3",
      })
    ).toBeNull();
  });
});

// The domain page shows the re-audit's steps. The worker writes the current
// phase into the lock; the page reads it through GET audit-one.
describe("audit-one lock phase", () => {
  it("records the owner's phase and reports it with its elapsed time", async () => {
    const token = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });

    clock.now = 5_000;
    await setAuditOneLockPhase("p1", token!, "auditing");

    clock.now = 65_000;
    expect(await readAuditOneLock("p1")).toEqual({
      status: "auditing",
      domain: AuditDomain.SECURITY,
      runId: null,
      startedAt: 0,
      elapsed: 65,
      phase: "auditing",
      phaseElapsed: 60,
    });
  });

  // A second re-audit can start between two polls of the domain page. The
  // start time tells the page that the lock now belongs to a new re-audit.
  it("reports a different start time for the next re-audit", async () => {
    const first = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });
    await releaseAuditOneLock("p1", first!);

    clock.now = 2_000;
    await acquireAuditOneLock("p1", { domain: AuditDomain.SECURITY, userId: "u1" });

    expect(await readAuditOneLock("p1")).toMatchObject({
      status: "auditing",
      startedAt: 2_000,
      elapsed: 0,
    });
  });

  it("keeps the lock's TTL when it writes the phase", async () => {
    const token = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });

    clock.now = 800_000;
    await setAuditOneLockPhase("p1", token!, "checking");

    clock.now = 900_001; // past the TTL set at acquire
    expect(await readAuditOneLock("p1")).toEqual({ status: "idle" });
  });

  it("ignores a phase from a foreign token", async () => {
    await acquireAuditOneLock("p1", { domain: AuditDomain.SECURITY, userId: "u1" });

    await setAuditOneLockPhase("p1", "not-the-owner", "scoring");

    expect(await readAuditOneLock("p1")).toMatchObject({ status: "auditing", phase: null });
  });

  it("never turns a failed marker back into a running lock", async () => {
    const token = await acquireAuditOneLock("p1", {
      domain: AuditDomain.SECURITY,
      userId: "u1",
    });
    await markAuditOneLockFailed("p1", token!, {
      domain: AuditDomain.SECURITY,
      userId: "u1",
      runId: "run-1",
      error: "timed out",
    });

    await setAuditOneLockPhase("p1", token!, "scoring");

    expect(await readAuditOneLock("p1")).toMatchObject({
      status: "failed",
      domain: AuditDomain.SECURITY,
      error: "timed out",
    });
  });

  it("reports no phase for a value it does not know", async () => {
    redisStore.set("audit-one:lock:p1", {
      value: JSON.stringify({
        domain: AuditDomain.SECURITY,
        userId: "u1",
        token: "t",
        startedAt: 0,
        phase: "compiling",
        phaseStartedAt: 0,
      }),
      expireAt: 900_000,
    });

    expect(await readAuditOneLock("p1")).toMatchObject({
      status: "auditing",
      phase: null,
      phaseElapsed: null,
    });
  });
});

// A caller that moves the project's clone must know that no re-audit reads it.
// The display read answers `idle` when it cannot tell; the strict read throws.
describe("audit-one lock: the strict read", () => {
  it("reports the same state as the display read while Redis answers", async () => {
    expect(await readAuditOneLockStrict("p1")).toEqual({ status: "idle" });

    await acquireAuditOneLock("p1", { domain: AuditDomain.SECURITY, userId: "u1" });

    expect(await readAuditOneLockStrict("p1")).toEqual(await readAuditOneLock("p1"));
    expect(await readAuditOneLockStrict("p1")).toMatchObject({ status: "auditing" });
  });

  it("throws when Redis cannot be read; the display read stays idle", async () => {
    await acquireAuditOneLock("p1", { domain: AuditDomain.SECURITY, userId: "u1" });
    redisDown.get = true;

    await expect(readAuditOneLockStrict("p1")).rejects.toBeInstanceOf(AuditOneLockUnreadableError);
    expect(await readAuditOneLock("p1")).toEqual({ status: "idle" });
  });

  it("throws when Redis never answers; the display read stays idle", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      redisDown.getHangs = true;

      const strict = expect(readAuditOneLockStrict("p1")).rejects.toBeInstanceOf(
        AuditOneLockUnreadableError
      );
      const display = readAuditOneLock("p1");
      await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS);

      await strict;
      expect(await display).toEqual({ status: "idle" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws on a lock value it cannot parse", async () => {
    redisStore.set("audit-one:lock:p1", { value: "not json", expireAt: 900_000 });

    await expect(readAuditOneLockStrict("p1")).rejects.toBeInstanceOf(AuditOneLockUnreadableError);
  });
});

it("does not hold a checkout indefinitely for a stalled re-audit lock update", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    redisDown.evalHangs = true;
    const pending = Promise.all([
      releaseAuditOneLock("p1", "token"),
      renewAuditOneLock("p1", "token"),
      setAuditOneLockPhase("p1", "token", "checking"),
      markAuditOneLockFailed("p1", "token", {
        domain: AuditDomain.SECURITY, userId: "u", runId: "r", error: "failed",
      }),
    ]);
    await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS);
    await pending;
  } finally {
    vi.useRealTimers();
  }
}, 2_000);
