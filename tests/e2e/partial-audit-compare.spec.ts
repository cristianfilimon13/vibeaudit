import { randomUUID } from "node:crypto";
import type { Locator } from "@playwright/test";
import bcrypt from "bcryptjs";
import { coverageMessage, type RunCoverage } from "../../src/lib/audit/coverage-message";
import { expect, test as base, type Page } from "./fixtures/project-route";

// A partial run next to a complete one: in the lists, in the compare picker and in
// the comparison, in both directions. The expected numbers come from the API
// answers. The proxy allows 100 API requests per minute from one address, so each
// page opens once per direction and carries all its checks.

type ProjectRoute = Parameters<Parameters<typeof base>[2]>[0]["projectRoute"];

const test = base.extend<{ newOwnerPage: Page }>({
  // The dashboard reads the 50 latest runs of the whole account. The shared owner can
  // have 50 newer ones, so this page belongs to an owner that has only this project.
  newOwnerPage: async ({ browser, projectRoute: { db, project } }, runFixture) => {
    const email = `partial-lists-${randomUUID()}@example.com`;
    const password = "PartialLists-123!";
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      await db.user.create({
        data: {
          email,
          name: "Partial Lists",
          password: await bcrypt.hash(password, 10),
          emailVerified: new Date(),
          projects: { connect: { id: project.id } },
        },
      });
      const page = await context.newPage();
      await page.goto("/auth/login");
      await page.getByLabel("Email").fill(email);
      await page.getByLabel("Password").fill(password);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.waitForURL(/\/dashboard/);
      await runFixture(page);
    } finally {
      await context.close();
      // Takes the project with it.
      await db.user.deleteMany({ where: { email } });
    }
  },
});

// On a narrower page the run list cuts its columns.
test.use({ viewport: { width: 1600, height: 1000 } });

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "storageState", "Reports need a signed-in owner.");
});

const DOMAINS = ["SECURITY", "ACCESSIBILITY", "PERFORMANCE", "DEVOPS"] as const;
type Domain = (typeof DOMAINS)[number];
const PARTIAL = "Partial audit · 2 of 4 domains audited. Performance failed. DevOps has no result.";

/** The titles of an audited domain, or "FAILED". A domain that is absent has no result. */
type Outcomes = Partial<Record<Domain, { grade: "A" | "C"; titles: string[] } | "FAILED">>;

/** Every run stores the grade A, the partial one too: no screen may show it. */
async function seedRun(
  { db }: ProjectRoute,
  runId: string,
  minutesAgo: number,
  outcomes: Outcomes,
): Promise<void> {
  const at = new Date(Date.now() - minutesAgo * 60_000);
  const results = await Promise.all(
    DOMAINS.flatMap((domain) => {
      const outcome = outcomes[domain];
      return outcome === undefined ? [] : [{ domain, outcome }];
    }).map(async ({ domain, outcome }) => {
      const prompt = await db.auditPrompt.findFirstOrThrow({
        where: { domain, active: true },
        orderBy: { version: "desc" },
        select: { id: true, version: true },
      });
      const base = { auditPromptId: prompt.id, promptVersion: prompt.version, createdAt: at };
      if (outcome === "FAILED") {
        const failure = `# ${domain} Audit Failed\n\nError: The run was interrupted.`;
        return { ...base, markdownRaw: failure, markdownRefined: failure };
      }
      return {
        ...base,
        gradeRefined: outcome.grade,
        findingsCompleteAt: at,
        markdownRaw: "# Synthetic report",
        markdownRefined: "# Synthetic report",
        findings: {
          create: outcome.titles.map((title) => ({
            title,
            severity: "HIGH" as const,
            category: "Synthetic",
            description: "A synthetic finding.",
            filePath: "src/api.ts",
            lineNumber: 1,
            fingerprint: randomUUID(),
          })),
        },
      };
    }),
  );
  await db.auditRun.update({
    where: { id: runId },
    data: {
      engine: "claude_api",
      phasePlan: [[...DOMAINS]],
      overallGradeRefined: "A",
      createdAt: at,
      completedAt: at,
      results: { create: results },
      refinementRun: {
        create: {
          status: "COMPLETED",
          rulesVersion: "synthetic",
          reviewerModelVersion: "synthetic",
          reviewerPromptVersion: "synthetic",
        },
      },
    },
  });
}

/**
 * The older run audited every domain. In the newer one PERFORMANCE failed, so its
 * finding shows under SECURITY, which also has the only finding that is really new.
 */
async function seedPair(route: ProjectRoute): Promise<void> {
  await seedRun(route, route.previous.id, 2, {
    SECURITY: { grade: "C", titles: ["Missing input check"] },
    ACCESSIBILITY: { grade: "A", titles: [] },
    PERFORMANCE: { grade: "C", titles: ["Query without a limit"] },
    DEVOPS: { grade: "C", titles: ["Container runs as root"] },
  });
  await seedRun(route, route.run.id, 1, {
    SECURITY: {
      grade: "C",
      titles: ["Missing input check", "Query without a limit", "Verbose error text"],
    },
    ACCESSIBILITY: { grade: "A", titles: [] },
    PERFORMANCE: "FAILED",
  });
}

/** Refuses every request that changes state: reading must not send one. */
async function interceptWrites(page: Page): Promise<string[]> {
  const writes: string[] = [];
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (["GET", "HEAD", "OPTIONS"].includes(request.method()) || path.startsWith("/api/auth/")) {
      return route.continue();
    }
    writes.push(`${request.method()} ${path}`);
    return route.abort();
  });
  return writes;
}

async function getJson<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.status(), path).toBe(200);
  return (await response.json()) as T;
}

/** A run or a project in a list. */
interface Listed {
  id: string;
  overallGrade?: string | null;
  score?: number | null;
  findingCount?: number | null;
  coverage: RunCoverage | null;
}

interface Comparison {
  currentRun: { overallGrade: string | null; coverage: RunCoverage };
  previousRun: { overallGrade: string | null; coverage: RunCoverage };
  newFindings: { title: string }[];
  resolvedFindings: { title: string }[];
  summary: { newCount: number; resolvedCount: number };
}

function byId<T extends { id: string }>(items: T[], id: string): T {
  const item = items.find((candidate) => candidate.id === id);
  if (!item) throw new Error(`The list has no ${id}`);
  return item;
}

const gradePills = (scope: Locator) => scope.getByRole("img", { name: /^Grade [A-F]$/ });

test("the lists show a partial run without a grade, and the complete run with one", async ({
  newOwnerPage: page,
  projectRoute,
}) => {
  await seedPair(projectRoute);
  const writes = await interceptWrites(page);
  const { project, run, previous } = projectRoute;
  const main = page.getByRole("main");
  const runRow = (slug: string) => main.locator(`a[href="/projects/${project.slug}/runs/${slug}"]`);

  await test.step("dashboard", async () => {
    const { recentRuns } = await getJson<{ recentRuns: Listed[] }>(page, "/api/dashboard");
    const partial = byId(recentRuns, run.id);
    const complete = byId(recentRuns, previous.id);
    expect(partial).toMatchObject({ overallGrade: null, score: null, findingCount: 3 });
    expect(partial.coverage && coverageMessage(partial.coverage)).toBe(PARTIAL);
    expect(complete).toMatchObject({ coverage: { complete: true }, findingCount: 3 });
    expect(complete.overallGrade).toMatch(/^[A-E]$/);

    await page.goto("/dashboard");
    await main.getByLabel("Filter runs by project name").fill(project.slug);
    const partialRow = runRow(run.slug).filter({ hasText: project.slug });
    await expect(partialRow).toContainText(PARTIAL);
    await expect(partialRow).toContainText("COMPLETE");
    await expect(gradePills(partialRow)).toHaveCount(0);
    const completeRow = runRow(previous.slug).filter({ hasText: project.slug });
    await expect(completeRow.getByRole("img", { name: `Grade ${complete.overallGrade}` })).toBeVisible();
    await expect(completeRow).toContainText(String(complete.score));
    await expect(completeRow).not.toContainText("Partial audit");
  });

  await test.step("projects list", async () => {
    await page.goto(`/projects?search=${project.slug}`);
    const card = main.locator(`a[href="/projects/${project.slug}"]`);
    await expect(card).toContainText(PARTIAL);
    await expect(card.getByRole("img", { name: "Grade unknown" })).toBeVisible();
    await expect(gradePills(card)).toHaveCount(0);
    // A green "0 critical" would read as a clean audit of the domains left out.
    await expect(card).not.toContainText("0 critical");
  });

  expect(writes).toEqual([]);
});

/** The page of one comparison says what the API answers, and what cannot be compared. */
async function expectComparison(page: Page, route: ProjectRoute, newer: "run" | "previous"): Promise<void> {
  const { project, run, previous } = route;
  const a = route[newer];
  const b = newer === "run" ? previous : run;
  const body = await getJson<Comparison>(page, `/api/runs/${a.id}/compare/${b.id}`);
  const partialSide = newer === "run" ? body.currentRun : body.previousRun;
  const completeSide = newer === "run" ? body.previousRun : body.currentRun;
  // Only the finding of a domain that both runs audited changed.
  const changed = newer === "run" ? body.newFindings : body.resolvedFindings;
  expect(changed.map(({ title }) => title)).toEqual(["Verbose error text"]);
  expect(body.summary).toMatchObject(
    newer === "run" ? { newCount: 1, resolvedCount: 0 } : { newCount: 0, resolvedCount: 1 },
  );
  expect(partialSide.overallGrade).toBeNull();
  expect(completeSide.overallGrade).toBe("A");

  const main = page.getByRole("main");
  const label = (id: string) => id.slice(-5);
  await expect(main.getByRole("heading", { level: 1 })).toHaveText(
    new RegExp(`Run #${label(a.id)}\\s+vs\\.\\s+Run #${label(b.id)}`),
  );
  await expect(main).toContainText(
    `${body.summary.resolvedCount} resolved · ${body.summary.newCount} new · score not comparable`,
  );
  await expect(main.getByText(PARTIAL, { exact: true })).toHaveCount(1);
  await expect(main.getByText("Not comparable", { exact: true })).toBeVisible();
  await expect(main).toContainText(
    "New and resolved count only the domains that both runs audited. Left out: Performance and DevOps.",
  );
  await expect(main).toContainText("changed in the 2 domains both runs audited");

  // Each domain that was not audited has a link to its page in the partial run.
  const links = main.getByRole("list", { name: "Domains that were not audited" }).getByRole("link");
  await expect(links).toHaveText(["Performance", "DevOps"]);
  await expect(links.last()).toHaveAttribute(
    "href",
    `/projects/${project.slug}/runs/${run.slug}/domains/devops`,
  );

  // The rows open the page of the domain in run A.
  const row = (domain: Domain) =>
    main
      .locator(`a[href="/projects/${project.slug}/runs/${a.slug}/domains/${domain.toLowerCase()}"]`)
      .filter({ hasText: /Not audited|±0|No delta/ });
  for (const domain of ["PERFORMANCE", "DEVOPS"] as const) {
    await expect(row(domain)).toContainText("Not audited");
    await expect(gradePills(row(domain))).toHaveCount(1);
  }
  for (const domain of ["SECURITY", "ACCESSIBILITY"] as const) {
    await expect(row(domain)).not.toContainText("Not audited");
    await expect(gradePills(row(domain))).toHaveCount(2);
  }
}

test("the compare picker and the comparison count only the domains that both runs audited", async ({
  page,
  projectRoute,
}) => {
  await seedPair(projectRoute);
  const writes = await interceptWrites(page);
  const { project, run, previous } = projectRoute;
  const main = page.getByRole("main");
  const newerColumn = main.locator("section").filter({ hasText: "A — Newer" });

  await test.step("the newer run is the partial one", async () => {
    await page.goto(`/projects/${project.slug}/compare`);
    const partialCard = newerColumn.getByRole("button", { name: /Run #1/ });
    await expect(partialCard).toHaveAttribute("aria-pressed", "true");
    await expect(partialCard).toContainText(PARTIAL);
    await expect(partialCard).toContainText("3 findings");
    await expect(partialCard).not.toContainText("/100");
    await expect(gradePills(partialCard)).toHaveCount(0);
    const completeCard = newerColumn.getByRole("button", { name: /Run #2/ });
    await expect(completeCard).toContainText("/100");
    await expect(gradePills(completeCard)).toHaveCount(1);

    await page.getByRole("button", { name: "Compare run #1 vs run #2" }).click();
    await page.waitForURL(`**/projects/${project.slug}/compare/${run.slug}/${previous.slug}`);
    await expectComparison(page, projectRoute, "run");
  });

  await test.step("the newer run is the complete one", async () => {
    await main.getByRole("link", { name: "Change range" }).click();
    await expect(newerColumn.getByRole("button", { name: /Run #1/ })).toHaveAttribute("aria-pressed", "true");
    await main.getByRole("button", { name: "Swap runs" }).click();
    await page.getByRole("button", { name: "Compare run #2 vs run #1" }).click();
    await page.waitForURL(`**/projects/${project.slug}/compare/${previous.slug}/${run.slug}`);
    await expectComparison(page, projectRoute, "previous");
  });

  expect(writes).toEqual([]);
});
