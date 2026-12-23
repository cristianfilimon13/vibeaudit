import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PrismaPg } from "@prisma/adapter-pg";
import { config as loadEnv } from "dotenv";
import { PrismaClient, type Prisma } from "../../src/generated/prisma";
import { computeDomainMatchInputsHash, toDomainMatchInput } from "../../src/lib/audit/domain-match/inputs";
import { DOMAIN_MATCH_PROMPT_VERSION } from "../../src/lib/audit/domain-match/prompt";

// The domain comparison end to end: the domain page links to the
// comparison, the page reads the history and the stored match from the API,
// and it shows the groups the match wrote. The match is stored with the hash
// of the seeded findings, so the page must not ask the server to match again
// (that would call the audit engine).
const authState = process.env.E2E_AUTH_STATE;
const authEmail = process.env.E2E_PROJECT_FLOW_EMAIL ?? "e2e-project-flow@example.com";

loadEnv({ path: ".env", quiet: true });

const connectionString = process.env.DATABASE_URL;
const prisma = connectionString
  ? new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  : null;

const suffix = randomUUID().slice(0, 8);
const projectSlug = `domain-compare-e2e-${suffix}`;
const projectName = `Domain Compare E2E ${suffix}`;
const runSlug = "2026-11-30";
const olderCreatedAt = new Date("2026-11-25T09:00:00.000Z");
const replacedAt = new Date("2026-11-30T09:00:00.000Z");
let projectId: string | null = null;
let promptId: string | null = null;

test.use(authState ? { storageState: authState } : {});
test.describe.configure({ mode: "serial" });
test.skip(
  !authState,
  "Set E2E_AUTH_STATE to a logged-in Playwright storageState file to run the domain comparison test."
);

test.beforeAll(async () => {
  test.skip(!prisma, "DATABASE_URL is required for domain comparison E2E fixtures.");
  if (!prisma) return;
  const user = await prisma.user.findUnique({ where: { email: authEmail }, select: { id: true } });
  if (!user) throw new Error(`E2E auth user not found for ${authEmail}`);

  const prompt = await prisma.auditPrompt.create({
    data: {
      domain: "ACCESSIBILITY",
      version: 100_000_000 + Math.floor(Math.random() * 900_000_000),
      name: "Accessibility",
      content: "Audit accessibility",
    },
  });
  promptId = prompt.id;
  const project = await prisma.project.create({
    data: {
      userId: user.id,
      name: projectName,
      slug: projectSlug,
      repoPath: "/tmp/domain-compare-e2e",
      repoType: "filesystem",
      branch: "main",
      repoStatus: "READY",
    },
  });
  projectId = project.id;
  const run = await prisma.auditRun.create({
    data: {
      projectId: project.id,
      slug: runSlug,
      runNumber: 7,
      status: "COMPLETED",
      triggeredBy: "manual",
      engine: "claude_cli",
      keySource: "managed",
      completedAt: replacedAt,
    },
  });
  const result = (data: { createdAt: Date; deletedAt?: Date; grade: string }) => prisma.auditResult.create({
    data: {
      auditRunId: run.id,
      auditPromptId: prompt.id,
      promptVersion: prompt.version,
      markdownRaw: `## Grade: ${data.grade}`,
      findingsCompleteAt: data.createdAt,
      ...data,
    },
  });
  // The re-audit replaced the older result: it keeps its findings, soft-deleted with it.
  const older = await result({ createdAt: olderCreatedAt, deletedAt: replacedAt, grade: "C" });
  const live = await result({ createdAt: replacedAt, grade: "B" });

  const finding = (auditResultId: string, title: string, extra: Partial<Prisma.FindingUncheckedCreateInput> = {}) =>
    prisma.finding.create({
      data: {
        auditResultId,
        severity: "HIGH",
        category: "Accessibility",
        title,
        description: `${title} on the checkout form.`,
        filePath: "src/app/checkout/page.tsx",
        fingerprint: randomUUID(),
        ...extra,
      },
    });
  const olderInput = await finding(older.id, "Unlabeled email input", { status: "FALSE_POSITIVE", deletedAt: replacedAt });
  const olderAlt = await finding(older.id, "Missing alt text on product images", { deletedAt: replacedAt });
  const liveInput = await finding(live.id, "Unlabeled email input", {
    status: "FALSE_POSITIVE",
    markMovedFromId: olderInput.id,
  });
  const liveContrast = await finding(live.id, "Low contrast on muted labels", { severity: "MEDIUM" });

  await prisma.domainResultMatch.create({
    data: {
      auditRunId: run.id,
      newerResultId: live.id,
      olderResultId: older.id,
      trigger: "REAUDIT",
      status: "COMPLETED",
      pairs: [{ olderFindingId: olderInput.id, newerFindingId: liveInput.id, reason: "Same unlabeled input" }],
      engine: "claude_cli",
      promptVersion: DOMAIN_MATCH_PROMPT_VERSION,
      inputsHash: computeDomainMatchInputsHash(
        [olderInput, olderAlt].map(toDomainMatchInput),
        [liveInput, liveContrast].map(toDomainMatchInput),
      ),
      matchedAt: replacedAt,
      marksMovedAt: replacedAt,
    },
  });
});

test.afterAll(async () => {
  if (projectId) await prisma?.project.deleteMany({ where: { id: projectId } });
  if (promptId) await prisma?.auditPrompt.deleteMany({ where: { id: promptId } });
  await prisma?.$disconnect();
});

test("the domain page opens the comparison the re-audit match wrote", async ({ page }) => {
  const matchRequests: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/match")) matchRequests.push(request.url());
  });

  await page.goto(`/projects/${projectSlug}/runs/${runSlug}/domains/accessibility`);
  await page.getByRole("link", { name: "Compare audits" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${projectSlug}/runs/${runSlug}/domains/accessibility/compare`));

  // The breadcrumb names the project and the run the way the domain page does.
  const breadcrumb = page.getByRole("navigation", { name: "Current project and audit run" });
  await expect(breadcrumb).toContainText(projectName);
  await expect(breadcrumb).toContainText("Run #7");

  await page.getByRole("button", { name: /^Still there/ }).click();
  await expect(page.getByText("Unlabeled email input").filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText(/Mark moved from/).filter({ visible: true }).first()).toBeVisible();

  await page.getByRole("button", { name: /^Fixed/ }).click();
  await expect(page.getByText("Missing alt text on product images").filter({ visible: true }).first()).toBeVisible();

  await page.getByRole("button", { name: /^New/ }).click();
  await expect(page.getByText("Low contrast on muted labels").filter({ visible: true }).first()).toBeVisible();

  // The stored match agreed with the findings, so nothing asked the engine to match again.
  expect(matchRequests).toEqual([]);
});
