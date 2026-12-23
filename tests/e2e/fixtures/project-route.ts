import { randomUUID } from "node:crypto";
import { test as base } from "@playwright/test";
import { PrismaPg } from "@prisma/adapter-pg";
import { config as loadEnv } from "dotenv";
import type { CostSummaryData } from "../../../src/components/audit/cost-summary";
import { PrismaClient } from "../../../src/generated/prisma";

loadEnv({ path: ".env", quiet: true });

export const costSummary: CostSummaryData = {
  actualCostUsd: null,
  actualCostMode: "none",
  estimatedCostUsd: null,
  estimatedCostLowUsd: null,
  estimatedCostHighUsd: null,
  estimatedTokens: null,
  estimateBasis: null,
  totalTokens: 1200,
  durationMs: 120000,
  domainCount: 1,
  engine: "claude_api",
};

type Route = { id: string; slug: string };
type ProjectRoute = {
  db: PrismaClient;
  project: Route;
  run: Route;
  previous: Route;
};

// The server layout resolves slugs before Playwright's client-side API mocks
// can run. Give every test its own project and actual slug-to-ID mappings.
export const test = base.extend<{ projectRoute: ProjectRoute }>({
  projectRoute: async ({}, runFixture) => {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is required for project routes");
    const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
    const project = { id: randomUUID(), slug: `report-${randomUUID()}` };
    const run = { id: randomUUID(), slug: "2026-05-09" };
    const previous = { id: randomUUID(), slug: "2026-05-08" };
    try {
      const user = await db.user.findUniqueOrThrow({
        where: { email: process.env.E2E_PROJECT_FLOW_EMAIL ?? "e2e-project-flow@example.com" },
        select: { id: true },
      });
      await db.project.create({
        data: {
          ...project,
          userId: user.id,
          name: project.slug,
          repoPath: "https://github.com/sample/review-notes",
          repoType: "github_pat",
          repoStatus: "READY",
          branch: "main",
          auditRuns: {
            create: [previous, run].map((item, i) => ({
              ...item,
              runNumber: i + 1,
              status: "COMPLETED" as const,
              createdAt: new Date(item.slug),
              completedAt: new Date(item.slug),
            })),
          },
        },
      });
      try {
        await runFixture({ db, project, run, previous });
      } finally {
        await db.project.deleteMany({ where: project });
      }
    } finally {
      await db.$disconnect();
    }
  },
});

export { expect, type Page } from "@playwright/test";
