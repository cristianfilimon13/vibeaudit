import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { PrismaPg } from "@prisma/adapter-pg";
import { config as loadEnv } from "dotenv";
import { PrismaClient } from "../../src/generated/prisma";

const authState = process.env.E2E_AUTH_STATE;
const authEmail = process.env.E2E_PROJECT_FLOW_EMAIL ?? "e2e-project-flow@example.com";

loadEnv({ path: ".env", quiet: true });

const connectionString = process.env.DATABASE_URL;
const prisma = connectionString
  ? new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  : null;

let userId: string;

test.use(authState ? { storageState: authState } : {});
test.describe.configure({ mode: "serial" });
test.skip(
  !authState,
  "Set E2E_AUTH_STATE to a logged-in Playwright storageState file to run add-project flow tests."
);

test.beforeAll(async () => {
  test.skip(!prisma, "DATABASE_URL is required for add-project E2E fixtures.");

  const user = await prisma.user.findUnique({
    where: { email: authEmail },
    select: { id: true },
  });

  if (!user) {
    throw new Error(`E2E auth user not found for ${authEmail}`);
  }

  userId = user.id;
});

test.afterAll(async () => {
  await prisma?.$disconnect();
});

async function seedProjectFixture(projectId: string, name: string, slug: string) {
  if (!prisma) throw new Error("Prisma unavailable");

  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.project.create({
    data: {
      id: projectId,
      userId,
      name,
      slug,
      repoPath: `https://github.com/acme/${name.toLowerCase().replace(/\s+/g, "-")}`,
      repoType: "github_pat",
      branch: "main",
      repoStatus: "CLONING",
      promptGenerationStatus: "PENDING",
      auditRuns: {
        create: {
          slug: "2026-05-23",
          status: "PENDING",
          triggeredBy: "auto",
          branch: "main",
        },
      },
    },
  });
}

async function cleanupProjects(projectIds: string[]) {
  if (!prisma || projectIds.length === 0) return;
  await prisma.project.deleteMany({
    where: { id: { in: projectIds } },
  });
}

async function routeCommon(page: Page, sizeKb = 120_000) {
  await page.route("**/api/projects/discover/github?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        repos: [
          {
            nameWithOwner: "acme/app",
            stars: 12,
            updatedAt: "2026-05-22T00:00:00.000Z",
            defaultBranch: "main",
            language: "TypeScript",
            sizeKb,
          },
        ],
        hasMore: false,
      }),
    });
  });

  await page.route("**/api/projects/discover/github/branches?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        branches: ["main", "develop"],
        defaultBranch: "main",
      }),
    });
  });

  await page.route("**/api/audit/estimate-default*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        usdEstimate: 8,
        usdLow: 4,
        usdHigh: 12,
        defaultCapUsd: 10,
      }),
    });
  });

  await page.route("**/api/projects/discover/detect", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        name: "app",
        branches: ["main"],
        languages: [{ name: "TypeScript" }],
      }),
    });
  });
}

test("happy path redirects to the created project", async ({ page }) => {
  const suffix = randomUUID();
  const projectId = `proj-happy-${suffix}`;
  const slug = `app-happy-${suffix}`;
  await seedProjectFixture(projectId, `App ${suffix}`, slug);
  await routeCommon(page);

  await page.route("**/api/projects", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ id: projectId, slug, name: "App" }),
    });
  });

  try {
    await page.goto("/projects/new");
    // Step 1 picks the PAT source. Its title depends on whether the instance
    // has a GitHub App, so select it by source. The mocked repo list is the
    // PAT discovery.
    await page.locator('[data-source="github_pat"]').click();
    await page.getByRole("button", { name: /acme\/app/i }).click();
    await expect(page.getByRole("heading", { name: "acme/app" })).toBeVisible();
    await expect(page.getByText("117 MB")).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Branch" })).toBeVisible();
    const createButton = page.getByRole("button", { name: /Save & run/i });
    await expect(createButton).toBeEnabled();
    await createButton.click();
    // The project opens its first active audit after resolving the run slug.
    await expect(page).toHaveURL(`/projects/${slug}/runs/2026-05-23`, { timeout: 15_000 });
    await expect(page.getByRole("heading", { name: "Audit pending" })).toBeVisible();
    const projectLink = page.locator(`a[href="/projects/${slug}"]`);
    await expect(projectLink.getByRole("status", { name: "Audit running…" })).toBeVisible();
  } finally {
    await cleanupProjects([projectId]);
  }
});

test("duplicate flow offers create anyway and then redirects", async ({ page }) => {
  const existingSuffix = randomUUID();
  const projectSuffix = randomUUID();
  const existingProjectId = `existing-${existingSuffix}`;
  const projectId = `proj-dup-${projectSuffix}`;
  const existingSlug = `existing-app-${existingSuffix}`;
  const slug = `app-dup-${projectSuffix}`;
  await seedProjectFixture(existingProjectId, `Existing App ${existingSuffix}`, existingSlug);
  await seedProjectFixture(projectId, `App Duplicate ${projectSuffix}`, slug);
  await routeCommon(page);
  let createCount = 0;

  await page.route("**/api/projects", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    createCount += 1;
    if (createCount === 1) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          warning: "duplicate_repo",
          existingProjectId,
          existingSlug,
          existingName: "Existing App",
        }),
      });
      return;
    }
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ id: projectId, slug, name: "App" }),
    });
  });

  try {
    await page.goto("/projects/new");
    // Step 1 picks the PAT source. Its title depends on whether the instance
    // has a GitHub App, so select it by source. The mocked repo list is the
    // PAT discovery.
    await page.locator('[data-source="github_pat"]').click();
    await page.getByRole("button", { name: /acme\/app/i }).click();
    const createButton = page.getByRole("button", { name: /Save & run/i });
    await expect(createButton).toBeEnabled();
    await createButton.click();
    await expect(page.getByText(/Existing App already uses/i)).toBeVisible();
    await page.getByRole("button", { name: /Create anyway/i }).click();
    // The project opens its first active audit after resolving the run slug.
    await expect(page).toHaveURL(`/projects/${slug}/runs/2026-05-23`, { timeout: 15_000 });
    await expect(page.getByRole("heading", { name: "Audit pending" })).toBeVisible();
    const projectLink = page.locator(`a[href="/projects/${slug}"]`);
    await expect(projectLink.getByRole("status", { name: "Audit running…" })).toBeVisible();
  } finally {
    await cleanupProjects([existingProjectId, projectId]);
  }
});

test("oversized repositories stay blocked", async ({ page }) => {
  await routeCommon(page, 3_000_000);

  await page.goto("/projects/new");
  // Step 1 picks the PAT source. Its title depends on whether the instance
  // has a GitHub App, so select it by source. The mocked repo list is the
  // PAT discovery.
  await page.locator('[data-source="github_pat"]').click();
  await page.getByRole("button", { name: /acme\/app/i }).click();
  await expect(page.getByText(/Too large/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /Save & run/i })).toBeDisabled();
  await expect(page.getByRole("button", { name: /^Save$/ })).toBeDisabled();
});
