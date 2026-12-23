import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

function createPrismaClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL environment variable is required");
  }

  // Pool size is env-tunable without a code change.
  // Direct process.env read (not validateEnv) to keep this low-level client free of
  // the env-module import. Default: 10 in prod, 5 elsewhere.
  const defaultPoolMax = process.env.NODE_ENV === "production" ? 10 : 5;
  const parsedPoolMax = parseInt(process.env.DATABASE_POOL_MAX ?? "", 10);
  const poolMax = Number.isNaN(parsedPoolMax) || parsedPoolMax < 1 ? defaultPoolMax : parsedPoolMax;

  const adapter = new PrismaPg({
    connectionString,
    max: poolMax,
    idleTimeoutMillis: 30_000,
  });

  // The SQL query log is opt-in, in any NODE_ENV: in dev it hides the app's own
  // log lines. Same truthy values as booleanFromEnv in env.ts.
  const logQueries = /^(true|1|yes|on)$/i.test(process.env.LOG_SQL_QUERIES?.trim() ?? "");
  const levels: Array<"error" | "warn"> =
    process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"];

  return new PrismaClient({
    adapter,
    log: logQueries ? ["query", ...levels] : levels,
  });
}

export const prisma: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target: PrismaClient, prop: string | symbol) {
    if (!globalForPrisma.prisma) {
      globalForPrisma.prisma = createPrismaClient();
    }
    return Reflect.get(globalForPrisma.prisma, prop);
  },
});
