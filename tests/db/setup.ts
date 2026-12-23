import { afterAll } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma";

const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

if (!testDatabaseUrl) {
  throw new Error("TEST_DATABASE_URL is required for tests/db");
}

const adapter = new PrismaPg({
  connectionString: testDatabaseUrl,
  max: 5,
  idleTimeoutMillis: 30_000,
});

export const dbClient = new PrismaClient({
  adapter,
  log: ["error", "warn"],
});

afterAll(async () => {
  await dbClient.$disconnect();
});
