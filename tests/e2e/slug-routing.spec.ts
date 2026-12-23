import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PrismaPg } from "@prisma/adapter-pg";
import { config as loadEnv } from "dotenv";
import { PrismaClient } from "../../src/generated/prisma";

// Verifies slug-based routing end to end: slug URLs resolve, unknown
// slugs and stale cuid bookmarks 404, and a rename swaps the resolvable slug.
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
  "Set E2E_AUTH_STATE to a logged-in Playwright storageState file to run slug-routing tests."
);

test.beforeAll(async () => {
  test.skip(!prisma, "DATABASE_URL is required for slug-routing E2E fixtures.");
  const user = await prisma.user.findUnique({
    where: { email: authEmail },
    select: { id: true },
  });
  if (!user) throw new Error(`E2E auth user not found for ${authEmail}`);
  userId = user.id;
});

test.afterAll(async () => {
  await prisma?.$disconnect();
});

const NOT_FOUND = /could not be found|404/i;

test("slug URLs resolve; unknown slugs, stale cuids, and renamed slugs 404", async ({
  page,
}) => {
  if (!prisma) throw new Error("Prisma unavailable");
  const suffix = randomUUID().slice(0, 8);
  // Distinct from the slug, or step 4's "stale id" URL is the live slug.
  const projectId = `slug-e2e-id-${suffix}`;
  const slug = `slug-e2e-${suffix}`;
  const runSlug = "2026-06-16";

  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.project.create({
    data: {
      id: projectId,
      userId,
      name: `Slug E2E ${suffix}`,
      slug,
      repoPath: "/tmp/slug-e2e",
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
  });

  try {
    // 1. Project slug resolves.
    const projectRes = await page.goto(`/projects/${slug}`);
    expect(projectRes?.status()).toBeLessThan(400);
    await expect(page.getByText(NOT_FOUND)).toHaveCount(0);

    // 2. Run date slug resolves.
    await page.goto(`/projects/${slug}/runs/${runSlug}`);
    await expect(page.getByText(NOT_FOUND)).toHaveCount(0);

    // 3. Unknown run slug → not found.
    await page.goto(`/projects/${slug}/runs/1999-01-01`);
    await expect(page.getByText(NOT_FOUND).first()).toBeVisible();

    // 4. Stale cuid bookmark (the project id is not a slug) → not found.
    const staleCuid = await page.goto(`/projects/${projectId}`);
    expect(staleCuid?.status()).toBe(404);

    // 5. Rename recomputes the slug: the old slug 404s, the new one resolves.
    const renamedSlug = `${slug}-renamed`;
    await prisma.project.update({
      where: { id: projectId },
      data: { slug: renamedSlug },
    });

    const oldAfterRename = await page.goto(`/projects/${slug}`);
    expect(oldAfterRename?.status()).toBe(404);

    const newAfterRename = await page.goto(`/projects/${renamedSlug}`);
    expect(newAfterRename?.status()).toBeLessThan(400);
    await expect(page.getByText(NOT_FOUND)).toHaveCount(0);
  } finally {
    await prisma.project.deleteMany({ where: { id: projectId } });
  }
});
