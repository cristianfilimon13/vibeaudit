import { beforeEach, describe, expect, it, vi } from "vitest";

interface ProviderConfig {
  id: string;
  options: Record<string, unknown>;
}

type Authorize = (
  credentials: Record<string, unknown>,
  request: Request
) => Promise<unknown>;

const captured = vi.hoisted(() => ({ providers: [] as ProviderConfig[] }));
const mockFindUnique = vi.hoisted(() => vi.fn());
const mockCompare = vi.hoisted(() => vi.fn());
const redis = vi.hoisted(() => ({
  counters: new Map<string, number>(),
  down: false,
  silent: false,
}));

vi.mock("next-auth", () => ({
  default: (config: { providers: ProviderConfig[] }) => {
    captured.providers = config.providers;
    return { handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() };
  },
  CredentialsSignin: class extends Error {
    code = "credentials";
  },
}));

vi.mock("@auth/prisma-adapter", () => ({ PrismaAdapter: () => ({}) }));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ set: vi.fn() })),
}));

vi.mock("next-auth/providers/github", () => ({
  default: (options: Record<string, unknown>) => ({ id: "github", options }),
}));

vi.mock("next-auth/providers/credentials", () => ({
  default: (options: Record<string, unknown>) => ({ id: "credentials", options }),
}));

vi.mock("bcryptjs", () => ({
  default: { compare: (...args: unknown[]) => mockCompare(...args) },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { user: { findUnique: (...args: unknown[]) => mockFindUnique(...args) } },
}));

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// The fixed-window script and DEL, on a map.
vi.mock("@/lib/queue/client", () => {
  // src/lib/rate-limit.ts opens its own connection, never the shared one.
  const limiter = {
    status: "ready",
    eval: async (_script: string, _keys: number, key: string, windowMs: string) => {
      if (redis.down) throw new Error("redis is down");
      if (redis.silent) return new Promise<never>(() => undefined);
      const count = (redis.counters.get(key) ?? 0) + 1;
      redis.counters.set(key, count);
      return [count, Number(windowMs)];
    },
    del: async (key: string) => {
      if (redis.down) throw new Error("redis is down");
      if (redis.silent) return new Promise<never>(() => undefined);
      return redis.counters.delete(key) ? 1 : 0;
    },
    on: () => limiter,
    once: () => limiter,
    off: () => limiter,
    setMaxListeners: () => limiter,
  };
  return { createRedisConnection: () => limiter };
});

const EMAIL = "owner@example.com";
const RIGHT = "the-right-password";
let authorize: Authorize;
let hop = 0;

// Every request claims another client IP, as an attacker does on an install
// with no reverse proxy.
function signIn(password: string, email = EMAIL) {
  hop += 1;
  return authorize(
    { email, password },
    new Request("http://localhost:3135/api/auth/callback/credentials", {
      method: "POST",
      headers: { "x-forwarded-for": `10.0.0.${hop}` },
    })
  );
}

async function failTimes(count: number, email = EMAIL) {
  for (let i = 0; i < count; i += 1) {
    await expect(signIn("wrong", email)).resolves.toBeNull();
  }
}

beforeEach(async () => {
  vi.resetModules();
  redis.counters.clear();
  redis.down = false;
  redis.silent = false;
  hop = 0;
  mockFindUnique.mockReset();
  mockCompare.mockReset();
  mockFindUnique.mockImplementation(async ({ where }: { where: { email: string } }) =>
    where.email === "unknown@example.com"
      ? null
      : {
          id: "user-1",
          email: where.email,
          name: "Owner",
          role: "ADMIN",
          isSuperAdmin: true,
          password: "hash",
          emailVerified: new Date("2026-06-12T00:00:00.000Z"),
        }
  );
  mockCompare.mockImplementation(async (password: string) => password === RIGHT);
  await import("@/lib/auth");
  authorize = captured.providers.find((entry) => entry.id === "credentials")!.options
    .authorize as Authorize;
});

describe("login attempts per account", () => {
  it("stops an attacker that changes X-Forwarded-For on every request", async () => {
    await failTimes(10);
    mockCompare.mockClear();

    await expect(signIn("wrong")).rejects.toMatchObject({ code: "too_many_attempts" });
    expect(mockCompare).not.toHaveBeenCalled();
  });

  it("refuses the right password too while the account is limited", async () => {
    await failTimes(10);

    await expect(signIn(RIGHT)).rejects.toMatchObject({ code: "too_many_attempts" });
  });

  it("counts every spelling of one email in the same bucket", async () => {
    await failTimes(5, "owner@example.com");
    await failTimes(5, " OWNER@Example.com ");

    await expect(signIn("wrong")).rejects.toMatchObject({ code: "too_many_attempts" });
  });

  it("limits an unknown email the same way, so the answer does not reveal accounts", async () => {
    await failTimes(10, "unknown@example.com");

    await expect(signIn("wrong", "unknown@example.com")).rejects.toMatchObject({
      code: "too_many_attempts",
    });
  });

  it("does not limit another account", async () => {
    await failTimes(10);

    await expect(signIn(RIGHT, "second@example.com")).resolves.toMatchObject({ id: "user-1" });
  });

  it("starts again after a successful sign-in", async () => {
    await failTimes(9);
    await expect(signIn(RIGHT)).resolves.toMatchObject({ id: "user-1" });

    await failTimes(10);
  });

  it("never stores the raw email in Redis", async () => {
    await failTimes(1);

    expect([...redis.counters.keys()]).toHaveLength(1);
    expect([...redis.counters.keys()][0]).not.toContain("owner");
  });

  it("lets the owner sign in when Redis is down", async () => {
    redis.down = true;

    await expect(signIn(RIGHT)).resolves.toMatchObject({ id: "user-1" });
  });

  // The shared client queues commands while Redis is away and never rejects
  // them; a sign-in must not wait for Redis to come back.
  it("lets the owner sign in when Redis does not answer", async () => {
    redis.silent = true;
    vi.useFakeTimers();
    try {
      const pending = signIn(RIGHT);
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(pending).resolves.toMatchObject({ id: "user-1" });
    } finally {
      vi.useRealTimers();
    }
  });
});
