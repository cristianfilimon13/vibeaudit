import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The Postgres connection pool size is env-tunable via
// DATABASE_POOL_MAX, defaulting to 10 in production / 5 elsewhere, with a NaN/<1
// guard. We mock the adapter to capture the `max` it is constructed with and vary
// the env per case (resetModules + clearing the global singleton between loads).

const capturedAdapterOpts: Array<{ max?: number }> = [];
vi.mock("@prisma/adapter-pg", () => ({
  PrismaPg: class {
    constructor(opts: { max?: number }) {
      capturedAdapterOpts.push(opts);
    }
  },
}));
vi.mock("@/generated/prisma", () => ({
  PrismaClient: class {
    // The lazy proxy reads a property to trigger client creation; expose one.
    marker = true;
  },
}));

const ORIGINAL_ENV = { ...process.env };

async function poolMaxFor(env: {
  DATABASE_POOL_MAX?: string;
  NODE_ENV?: string;
}): Promise<number | undefined> {
  capturedAdapterOpts.length = 0;
  // Clear the cross-test singleton so a fresh client is constructed each load.
  (globalThis as unknown as { prisma?: unknown }).prisma = undefined;
  vi.resetModules();

  process.env.DATABASE_URL = "postgresql://u:p@localhost:5448/db?schema=public";
  if (env.DATABASE_POOL_MAX === undefined) delete process.env.DATABASE_POOL_MAX;
  else process.env.DATABASE_POOL_MAX = env.DATABASE_POOL_MAX;
  process.env.NODE_ENV = env.NODE_ENV ?? "development";

  const mod = await import("@/lib/prisma");
  // Touch a property to trigger lazy createPrismaClient → PrismaPg construction.
  void (mod.prisma as unknown as { marker?: boolean }).marker;
  return capturedAdapterOpts[0]?.max;
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("Prisma connection pool size", () => {
  it("uses DATABASE_POOL_MAX when set to a valid positive integer", async () => {
    expect(await poolMaxFor({ DATABASE_POOL_MAX: "20", NODE_ENV: "production" })).toBe(20);
  });

  it("defaults to 10 in production when unset", async () => {
    expect(await poolMaxFor({ NODE_ENV: "production" })).toBe(10);
  });

  it("defaults to 5 outside production when unset", async () => {
    expect(await poolMaxFor({ NODE_ENV: "development" })).toBe(5);
  });

  it("falls back to the default on a non-numeric value", async () => {
    expect(await poolMaxFor({ DATABASE_POOL_MAX: "abc", NODE_ENV: "development" })).toBe(5);
  });

  it("falls back to the default on a value below 1", async () => {
    expect(await poolMaxFor({ DATABASE_POOL_MAX: "0", NODE_ENV: "production" })).toBe(10);
  });
});
