import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Exercises the real enforceUserRateLimit → redisRateLimit wiring against a
// simulated Redis (fixed-window keyed by the full rl:user:* key).
const redisStore = vi.hoisted(
  () => new Map<string, { count: number; expireAt: number }>()
);
const clock = vi.hoisted(() => ({ now: 0 }));

vi.mock("@/lib/queue/client", () => ({
  createRedisConnection: () => ({
    eval: async (
      _script: string,
      _numkeys: number,
      key: string,
      windowMsStr: string
    ) => {
      const windowMs = Number(windowMsStr);
      const entry = redisStore.get(key);
      if (!entry || entry.expireAt <= clock.now) {
        redisStore.set(key, { count: 1, expireAt: clock.now + windowMs });
        return [1, windowMs];
      }
      entry.count++;
      return [entry.count, entry.expireAt - clock.now];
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

vi.mock("@/lib/env", () => ({
  validateEnv: () => ({ RATE_LIMIT_CREDENTIAL_PER_MIN: 5 }),
}));

vi.mock("@/lib/logger", () => ({
  log: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockGetAuthSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/helpers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/helpers")>();
  return { ...original, getAuthSession: mockGetAuthSession };
});

const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockUserUpdate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
      update: (...args: unknown[]) => mockUserUpdate(...args),
    },
  },
}));

vi.mock("@/lib/audit/anthropic-key", () => ({
  verifyAnthropicApiKey: vi.fn().mockResolvedValue(undefined),
  normalizeAnthropicKeyError: (error: unknown) =>
    error instanceof Error ? error.message : "Anthropic key verification failed.",
}));

vi.mock("@/lib/crypto/anthropic-key-encryption", () => ({
  encryptAnthropicKey: vi.fn(() => "enc-key"),
  decryptAnthropicKey: vi.fn(() => "sk-ant-api03-" + "a".repeat(32)),
  maskAnthropicKey: vi.fn(() => "sk-ant-...aaaa"),
}));

import { GET, PUT } from "@/app/api/user/anthropic-key/route";

const apiKey = "sk-ant-api03-" + "a".repeat(32);

const makePut = () =>
  new NextRequest("http://localhost/api/user/anthropic-key", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ apiKey }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  redisStore.clear();
  clock.now = 0;
  mockGetAuthSession.mockResolvedValue({ user: { id: "user-1" } });
  mockUserUpdate.mockResolvedValue({});
  mockUserFindUnique.mockResolvedValue({ anthropicApiKeyEncrypted: "enc-key" });
});

describe("per-user credential rate limit", () => {
  it("allows 5 writes then returns 429 on the 6th within the window", async () => {
    for (let i = 0; i < 5; i++) {
      const res = await PUT(makePut());
      expect(res.status).toBe(200);
    }
    const sixth = await PUT(makePut());
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get("Retry-After")).toBeTruthy();
  });

  it("does not rate-limit GET", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await GET();
      expect(res.status).toBe(200);
    }
  });

  it("is per-user — a different user is unaffected", async () => {
    for (let i = 0; i < 6; i++) await PUT(makePut());

    mockGetAuthSession.mockResolvedValue({ user: { id: "user-2" } });
    const res = await PUT(makePut());
    expect(res.status).toBe(200);
  });
});
