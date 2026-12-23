import { randomUUID } from "node:crypto";
import { expect, test, type Browser, type BrowserContext } from "@playwright/test";
import { PrismaPg } from "@prisma/adapter-pg";
import bcrypt from "bcryptjs";
import { config as loadEnv } from "dotenv";
import { PrismaClient } from "../../src/generated/prisma";

// The self-hosted fork without its SaaS surfaces, end to end:
// `/` goes to login or the dashboard, a user with no GitHub installation and
// no project lands on the dashboard (no onboarding gate), and the removed
// pages and APIs (share, onboarding, account deletion, waitlist, bulk prompt
// generation and import, the branch list) are gone.
// The spec seeds its own user, so it needs no E2E_AUTH_STATE. It signs in once
// and reuses that session: the proxy allows 200 /api/auth requests per IP per
// 15 minutes, and a UI sign-in per test burns through that on reruns.
loadEnv({ path: ".env", quiet: true });

const connectionString = process.env.DATABASE_URL;
const prisma = connectionString
  ? new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  : null;

const password = "OssSurfaces-123!";
const runSlug = "2026-06-16";

let email: string;
let userId: string;
let projectSlug: string;
let runId: string;
let session: Awaited<ReturnType<BrowserContext["storageState"]>>;

async function signedInPage(browser: Browser) {
  const context = await browser.newContext({ storageState: session });
  return { context, page: await context.newPage() };
}

test.describe("OSS fork without SaaS surfaces", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({}, workerInfo) => {
    test.skip(
      workerInfo.project.name !== "no-auth",
      "Seeds and signs in its own user; one project is enough."
    );
    test.skip(!prisma, "DATABASE_URL is required to seed the OSS surfaces user.");

    // Login looks the user up by the lowercased email.
    email = `oss-surfaces-${randomUUID().slice(0, 8)}@example.com`.toLowerCase();
    const user = await prisma.user.create({
      data: {
        email,
        name: "OSS Surfaces",
        password: await bcrypt.hash(password, 10),
        emailVerified: new Date(),
      },
    });
    userId = user.id;
  });

  test.afterAll(async () => {
    if (!prisma) return;
    // Projects and runs cascade from the user.
    if (userId) await prisma.user.delete({ where: { id: userId } });
    await prisma.$disconnect();
  });

  test("/ without a session goes to login, which offers no Google sign-in", async ({
    page,
  }) => {
    const response = await page.goto("/");

    expect(new URL(page.url()).pathname).toBe("/auth/login");
    expect(response?.status()).toBe(200);
    await expect(page.getByLabel("Email")).toBeVisible();
    await expect(page.getByRole("button", { name: /Google/i })).toHaveCount(0);
  });

  test("a user with no GitHub installation and no project lands on the dashboard", async ({
    page,
  }) => {
    if (!prisma) throw new Error("Prisma unavailable");
    expect(await prisma.githubInstallation.count({ where: { userId } })).toBe(0);
    expect(await prisma.project.count({ where: { userId } })).toBe(0);

    await page.goto("/auth/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(/\/dashboard$/);
    expect(new URL(page.url()).pathname).toBe("/dashboard");

    await page.goto("/");
    await page.waitForURL(/\/dashboard$/);
    session = await page.context().storageState();
  });

  test("removed pages 404 with a session", async ({ browser }) => {
    const { context, page } = await signedInPage(browser);

    for (const path of [
      "/share/abc123",
      "/onboarding/install-github-app",
      "/account/confirm-delete",
    ]) {
      const response = await page.goto(path);
      expect(response?.status(), path).toBe(404);
    }
    await context.close();
  });

  test("removed APIs are not served with a session", async ({ browser }) => {
    if (!prisma) throw new Error("Prisma unavailable");
    // The removed project routes answered 404 for a project the user does not
    // own, so they are called on a project the user owns: a live route would
    // answer 200 or 400 here, never 404 or 405.
    const owned = await prisma.project.create({
      data: {
        userId,
        name: "OSS Removed APIs Project",
        slug: `oss-removed-apis-${randomUUID().slice(0, 8)}`,
        repoPath: "/tmp/oss-surfaces",
        repoType: "filesystem",
        branch: "main",
        repoStatus: "READY",
        auditRuns: {
          create: {
            slug: runSlug,
            status: "COMPLETED",
            triggeredBy: "manual",
            completedAt: new Date(),
          },
        },
      },
      select: { id: true, auditRuns: { select: { id: true } } },
    });
    const { context, page } = await signedInPage(browser);

    const calls: [string, string][] = [
      ["POST", "/api/waitlist"],
      ["GET", "/api/share/abc123"],
      ["GET", "/api/share/abc123/export"],
      ["POST", "/api/runs/abc123/share"],
      ["DELETE", "/api/runs/abc123/share"],
      ["PATCH", "/api/user/onboarding-skipped"],
      ["POST", "/api/user/delete-confirmation"],
      ["DELETE", "/api/user"],
      ["GET", `/api/projects/${owned.id}/generate-prompts`],
      ["POST", `/api/projects/${owned.id}/generate-prompts`],
      ["POST", `/api/projects/${owned.id}/prompt-configs/import`],
      // GET /api/projects/{id}/branches is not here: the branch selector on
      // Run audit (2026-12-02) brought it back as a live route.
    ];

    for (const [method, path] of calls) {
      const response = await page.request.fetch(path, {
        method,
        maxRedirects: 0,
      });
      expect([404, 405], `${method} ${path}`).toContain(response.status());
    }

    // Not in `calls`: reparse deleted triaged findings (ADR-50), so its path
    // must be gone, and 405 would mean a route file is still there. The live
    // route answered 404 for a run the user does not own, so the run is theirs.
    const removedReparsePath = `/api/runs/${owned.auditRuns[0]!.id}/reparse`;
    const reparse = await page.request.post(removedReparsePath, { maxRedirects: 0 });
    expect(reparse.status(), `POST ${removedReparsePath}`).toBe(404);
    await context.close();
  });

  test("the removed reparse API without a session redirects to login", async ({
    playwright,
    baseURL,
  }) => {
    const anonymous = await playwright.request.newContext({
      baseURL,
      storageState: { cookies: [], origins: [] },
    });
    // The proxy redirects before it reads a run, so this ID needs no row.
    const response = await anonymous.post("/api/runs/no-such-run/reparse", { maxRedirects: 0 });
    expect(response.status()).toBe(307);
    expect(response.headers().location).toContain("/auth/login");
    await anonymous.dispose();
  });

  test("account settings show no billing or account deletion", async ({ browser }) => {
    const { context, page } = await signedInPage(browser);
    await page.goto("/settings");

    const tabs = page.getByRole("tab");
    await expect(tabs).toHaveText(["Account", "Integrations", "Notifications"]);

    for (const name of ["Account", "Integrations", "Notifications"]) {
      await page.getByRole("tab", { name }).click();
      await expect(page.getByRole("tabpanel", { name })).toBeVisible();
      await expect(page.getByText(/Billing|Invoice|Upgrade/i), name).toHaveCount(0);
      await expect(page.getByText(/Delete account/i), name).toHaveCount(0);
    }
    await context.close();
  });

  test("a completed run page offers local download and no share link", async ({
    browser,
  }) => {
    if (!prisma) throw new Error("Prisma unavailable");
    projectSlug = `oss-surfaces-${randomUUID().slice(0, 8)}`;
    // The export lists one report per domain result, and answers 404 for a run
    // with none, so the run gets one result.
    const prompt = await prisma.auditPrompt.findFirst({ select: { id: true } });
    if (!prompt) throw new Error("No audit prompt: run npm run db:seed");
    const project = await prisma.project.create({
      data: {
        userId,
        name: "OSS Surfaces Project",
        slug: projectSlug,
        repoPath: "/tmp/oss-surfaces",
        repoType: "filesystem",
        branch: "main",
        repoStatus: "READY",
        auditRuns: {
          create: {
            slug: runSlug,
            status: "COMPLETED",
            triggeredBy: "manual",
            completedAt: new Date(),
            results: {
              create: {
                auditPromptId: prompt.id,
                grade: "A",
                score: 100,
                markdownRaw: "# No findings",
                promptVersion: 1,
              },
            },
          },
        },
      },
      include: { auditRuns: { select: { id: true } } },
    });
    runId = project.auditRuns[0]!.id;

    const { context, page } = await signedInPage(browser);
    await page.goto(`/projects/${projectSlug}/runs/${runSlug}`);

    // A run with no runNumber is titled "Audit run"; the project name is the
    // back link above the title.
    await expect(page.getByRole("heading", { level: 1, name: "Audit run" })).toBeVisible();
    await expect(
      page.getByRole("main").getByRole("link", { name: "OSS Surfaces Project", exact: true })
    ).toBeVisible();
    await expect(page.getByRole("button", { name: /share/i })).toHaveCount(0);

    const exportResponse = await page.request.get(`/api/runs/${runId}/export`);
    expect(exportResponse.status()).toBe(200);
    expect(exportResponse.headers()["content-type"]).toBe("application/zip");
    await context.close();
  });

  test("local export without a session redirects to login", async ({
    playwright,
    baseURL,
  }) => {
    const anonymous = await playwright.request.newContext({
      baseURL,
      storageState: { cookies: [], origins: [] },
    });
    const response = await anonymous.get(`/api/runs/${runId}/export`, {
      maxRedirects: 0,
    });
    expect([307, 308]).toContain(response.status());
    expect(response.headers().location).toContain("/auth/login");
    await anonymous.dispose();
  });
});
