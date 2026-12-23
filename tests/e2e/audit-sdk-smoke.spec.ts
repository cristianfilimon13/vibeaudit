import { expect, test } from "@playwright/test";
import { PrismaPg } from "@prisma/adapter-pg";
import bcrypt from "bcryptjs";
import { config as loadEnv } from "dotenv";
import { PrismaClient } from "../../src/generated/prisma";

loadEnv({ path: ".env", quiet: true });

const connectionString = process.env.DATABASE_URL;
const prisma = connectionString
  ? new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  : null;

const password = "TelemetrySmoke-123!";
const promptDomain = "ARCHITECTURE";

let auditRunId: string;
let email: string;
let promptId: string;
let promptVersion: number;
let userId: string;

test.describe("Audit SDK telemetry smoke", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({}, workerInfo) => {
    test.skip(!prisma, "DATABASE_URL is required for authenticated telemetry smoke");

    const suffix = `${workerInfo.project.name}-${workerInfo.workerIndex}-${Date.now()}`;
    // Login looks the user up by the lowercased email; the project name in
    // the suffix ("storageState") is mixed-case.
    email = `sdk-telemetry-${suffix}@example.com`.toLowerCase();
    promptVersion = 900000 + Math.floor(Math.random() * 90000);

    await prisma.user.deleteMany({
      where: { email },
    });

    const user = await prisma.user.create({
      data: {
        email,
        name: "SDK Telemetry Smoke",
        password: await bcrypt.hash(password, 10),
        emailVerified: new Date(),
        role: "ADMIN",
        isSuperAdmin: true,
      },
    });
    userId = user.id;

    const project = await prisma.project.create({
      data: {
        userId,
        name: "SDK Telemetry Smoke Project",
        slug: "sdk-telemetry-smoke-project",
        repoPath: "/tmp/sdk-telemetry-smoke",
        repoType: "filesystem",
        branch: "main",
      },
    });

    const prompt = await prisma.auditPrompt.upsert({
      where: {
        domain_version: {
          domain: promptDomain,
          version: promptVersion,
        },
      },
      update: {
        name: "SDK Telemetry Smoke Prompt",
        content: "Smoke prompt",
        active: true,
      },
      create: {
        domain: promptDomain,
        version: promptVersion,
        name: "SDK Telemetry Smoke Prompt",
        content: "Smoke prompt",
        active: true,
      },
    });
    promptId = prompt.id;

    const run = await prisma.auditRun.create({
      data: {
        projectId: project.id,
        slug: "2026-01-01",
        status: "COMPLETED",
        triggeredBy: "manual",
        engine: "claude_sdk",
        overallGrade: "A",
      },
    });
    auditRunId = run.id;

    const result = await prisma.auditResult.create({
      data: {
        auditRunId,
        auditPromptId: promptId,
        grade: "A",
        score: 95,
        markdownRaw: "---\ngrade: A\n---\n# Smoke",
        promptVersion,
        tokensUsed: 123,
        durationMs: 456,
        toolCallsJson: [
          {
            toolName: "Read",
            args: { path: "package.json" },
            latencyMs: 12,
            success: true,
          },
        ],
        turnCount: 2,
        cacheReadInputTokens: 30,
        cacheCreationInputTokens: 10,
        exhaustedMaxTurns: false,
      },
    });

    await prisma.apiUsage.create({
      data: {
        userId,
        projectId: project.id,
        auditRunId,
        auditResultId: result.id,
        model: "claude-sonnet-4-20250514",
        kind: "AUDIT",
        inputTokens: 100,
        outputTokens: 23,
        cacheReadTokens: 30,
        cacheCreationTokens: 10,
        costUsd: "0.001234",
      },
    });
  });

  test.afterAll(async () => {
    if (!prisma) return;
    if (userId) {
      await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
    }
    if (promptId) {
      await prisma.auditPrompt.delete({ where: { id: promptId } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  test("telemetry API redirects unauthenticated requests to login", async ({
    playwright,
    baseURL,
  }) => {
    // This spec runs only in the storageState project, and the runner applies
    // that project's storageState to every request context it creates, so
    // the empty state has to be explicit.
    const anonymous = await playwright.request.newContext({
      baseURL,
      storageState: { cookies: [], origins: [] },
    });
    const response = await anonymous.get("/api/admin/audit-runs/smoke/telemetry", {
      maxRedirects: 0,
    });

    expect([307, 308]).toContain(response.status());
    expect(response.headers().location).toContain("/auth/login");
    await anonymous.dispose();
  });

  test("super-admin can read telemetry shape", async ({ page }) => {
    await page.goto("/auth/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(/\/dashboard/);

    const response = await page.request.get(
      `/api/admin/audit-runs/${auditRunId}/telemetry`
    );

    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      runId: auditRunId,
      turnCount: 2,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 10,
      byTool: {
        Read: {
          count: 1,
          errors: 0,
          avgLatencyMs: 12,
        },
      },
    });
    expect(body.domains[0]).toMatchObject({
      domain: promptDomain,
      grade: "A",
      turnCount: 2,
      costUsd: "0.001234",
    });
  });
});
