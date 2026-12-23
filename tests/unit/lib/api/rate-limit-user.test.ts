import { describe, it, expect, vi, beforeEach } from "vitest";

const mockRedisRateLimit = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));
vi.mock("@/lib/rate-limit", () => ({
  redisRateLimit: (...args: unknown[]) => mockRedisRateLimit(...args),
}));

import { enforceUserRateLimit } from "@/lib/api/rate-limit-user";

describe("enforceUserRateLimit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns null when under the limit", async () => {
    mockRedisRateLimit.mockResolvedValue({ limited: false, retryAfterMs: 0 });
    const result = await enforceUserRateLimit("user-1", "credential", {
      windowMs: 60_000,
      maxRequests: 5,
    });
    expect(result).toBeNull();
  });

  it("uses the rl:user:{userId}:{scope} key convention", async () => {
    mockRedisRateLimit.mockResolvedValue({ limited: false, retryAfterMs: 0 });
    await enforceUserRateLimit("user-1", "audit-trigger", {
      windowMs: 60_000,
      maxRequests: 10,
    });
    expect(mockRedisRateLimit).toHaveBeenCalledWith("rl:user:user-1:audit-trigger", {
      windowMs: 60_000,
      maxRequests: 10,
    });
  });

  it("returns a 429 with a ceil'd Retry-After (seconds) when over the limit", async () => {
    mockRedisRateLimit.mockResolvedValue({ limited: true, retryAfterMs: 4200 });
    const result = await enforceUserRateLimit("user-1", "credential", {
      windowMs: 60_000,
      maxRequests: 5,
    });
    expect(result).not.toBeNull();
    expect(result!.status).toBe(429);
    expect(result!.headers.get("Retry-After")).toBe("5");
  });
});
