import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Cross-cutting sweep tying the rate-limit layers together against one
// controllable Redis simulation: the proxy IP layer (src/proxy.ts) and the
// per-user layer (enforceUserRateLimit). The simulation can be flipped to throw
// to exercise the documented fail-open behavior.
const redisState = vi.hoisted(() => ({
  store: new Map<string, { count: number; expireAt: number }>(),
  now: 0,
  down: false,
}));
const mockWarn = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue/client", () => ({
  createRedisConnection: () => ({
    eval: async (
      _script: string,
      _numkeys: number,
      key: string,
      windowMsStr: string
    ) => {
      if (redisState.down) throw new Error("redis down");
      const windowMs = Number(windowMsStr);
      const entry = redisState.store.get(key);
      if (!entry || entry.expireAt <= redisState.now) {
        redisState.store.set(key, { count: 1, expireAt: redisState.now + windowMs });
        return [1, windowMs];
      }
      entry.count++;
      return [entry.count, entry.expireAt - redisState.now];
    },
    // src/lib/rate-limit.ts opens its own connection with createRedisConnection.
    status: "ready",
    on() {
      return this;
    },
    setMaxListeners() {
      return this;
    },
  }),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: mockWarn },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

import { proxy } from "@/proxy";
import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";

function registerReq() {
  return new NextRequest("https://example.test/api/auth/register", {
    headers: { "x-forwarded-for": "203.0.113.7" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  redisState.store.clear();
  redisState.now = 0;
  redisState.down = false;
});

describe("rate-limit sweep — proxy IP layer", () => {
  it("enforces the /api/auth/register limit (20/window) via Redis", async () => {
    let last: Response | undefined;
    for (let i = 0; i < 21; i++) {
      last = (await proxy(registerReq())) as Response;
    }
    expect(last?.status).toBe(429);
    expect(last?.headers.get("Retry-After")).toBeTruthy();
  });

  it("namespaces keys under rl:ip:", async () => {
    await proxy(registerReq());
    const keys = [...redisState.store.keys()];
    expect(keys.some((k) => k.startsWith("rl:ip:"))).toBe(true);
  });
});

describe("rate-limit sweep — per-user layer", () => {
  it("enforces a per-user limit and namespaces under rl:user:", async () => {
    const opts = { windowMs: 60_000, maxRequests: 3 };
    expect(await enforceUserRateLimit("u1", "credential", opts)).toBeNull();
    expect(await enforceUserRateLimit("u1", "credential", opts)).toBeNull();
    expect(await enforceUserRateLimit("u1", "credential", opts)).toBeNull();
    const limited = await enforceUserRateLimit("u1", "credential", opts);
    expect(limited?.status).toBe(429);

    const keys = [...redisState.store.keys()];
    expect(keys).toContain("rl:user:u1:credential");
  });

  it("keeps users independent", async () => {
    const opts = { windowMs: 60_000, maxRequests: 1 };
    await enforceUserRateLimit("u1", "audit-trigger", opts);
    expect((await enforceUserRateLimit("u1", "audit-trigger", opts))?.status).toBe(429);
    expect(await enforceUserRateLimit("u2", "audit-trigger", opts)).toBeNull();
  });
});

describe("rate-limit sweep — fail-open when Redis is down", () => {
  it("lets proxy requests through and logs a warning", async () => {
    redisState.down = true;
    let last: Response | undefined;
    for (let i = 0; i < 25; i++) {
      last = (await proxy(registerReq())) as Response;
    }
    // No 429 — unauthenticated /api request is allowed through to the app.
    expect(last?.status).not.toBe(429);
    expect(mockWarn).toHaveBeenCalledWith(
      "rate_limit_redis_unavailable",
      expect.any(Object)
    );
  });

  it("lets per-user requests through and logs a warning", async () => {
    redisState.down = true;
    const opts = { windowMs: 60_000, maxRequests: 1 };
    for (let i = 0; i < 5; i++) {
      expect(await enforceUserRateLimit("u1", "credential", opts)).toBeNull();
    }
    expect(mockWarn).toHaveBeenCalledWith(
      "rate_limit_redis_unavailable",
      expect.any(Object)
    );
  });
});
