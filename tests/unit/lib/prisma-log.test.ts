import { afterEach, describe, expect, it, vi } from "vitest";

// Prisma prints every SQL query when "query" is in `log`. In dev that hides the
// app's own log lines, so the query log is off unless LOG_SQL_QUERIES turns it
// on, in any NODE_ENV.

const capturedClientOpts: Array<{ log?: string[] }> = [];
vi.mock("@prisma/adapter-pg", () => ({ PrismaPg: class {} }));
vi.mock("@/generated/prisma", () => ({
  PrismaClient: class {
    marker = true;
    constructor(opts: { log?: string[] }) {
      capturedClientOpts.push(opts);
    }
  },
}));

const ORIGINAL_ENV = { ...process.env };

async function prismaLogFor(env: { LOG_SQL_QUERIES?: string; NODE_ENV: string }) {
  capturedClientOpts.length = 0;
  (globalThis as unknown as { prisma?: unknown }).prisma = undefined;
  vi.resetModules();

  process.env.DATABASE_URL = "postgresql://u:p@localhost:5448/db?schema=public";
  if (env.LOG_SQL_QUERIES === undefined) delete process.env.LOG_SQL_QUERIES;
  else process.env.LOG_SQL_QUERIES = env.LOG_SQL_QUERIES;
  process.env.NODE_ENV = env.NODE_ENV;

  const mod = await import("@/lib/prisma");
  void (mod.prisma as unknown as { marker?: boolean }).marker;
  return capturedClientOpts[0]?.log;
}

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("Prisma log levels", () => {
  it("keeps errors and warnings but not queries in development when LOG_SQL_QUERIES is unset", async () => {
    expect(await prismaLogFor({ NODE_ENV: "development" })).toEqual(["error", "warn"]);
  });

  it("logs only errors in production when LOG_SQL_QUERIES is unset", async () => {
    expect(await prismaLogFor({ NODE_ENV: "production" })).toEqual(["error"]);
  });

  it.each(["true", "1", "yes", "on", "TRUE"])("adds queries in development when LOG_SQL_QUERIES=%s", async (value) => {
    expect(await prismaLogFor({ LOG_SQL_QUERIES: value, NODE_ENV: "development" })).toEqual([
      "query",
      "error",
      "warn",
    ]);
  });

  it("adds queries in production too when LOG_SQL_QUERIES is on", async () => {
    expect(await prismaLogFor({ LOG_SQL_QUERIES: "true", NODE_ENV: "production" })).toEqual(["query", "error"]);
  });

  it.each(["false", "0", ""])("keeps queries off when LOG_SQL_QUERIES=%j", async (value) => {
    expect(await prismaLogFor({ LOG_SQL_QUERIES: value, NODE_ENV: "development" })).toEqual(["error", "warn"]);
  });
});
