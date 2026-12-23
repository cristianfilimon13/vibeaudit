import { costSummary, expect, test, type Page } from "./fixtures/project-route";

const now = new Date("2026-06-01T00:00:00Z").toISOString();
const previous = new Date("2026-05-22T00:00:00Z").toISOString();

const tierFindings = [
  {
    id: "f-resolved",
    severity: "HIGH",
    status: "FIXED",
    title: "Resolved SQL injection",
    description: "Was fixed",
    filePath: "src/a.ts",
    lineNumber: 10,
    codeSnippet: null,
    suggestion: null,
    category: "security",
    findingRef: "SEC-001",
    source: "LLM",
    acceptedRisk: null,
    analyzerRun: null,
    lineageStatus: "RESOLVED",
    firstSeenAt: previous,
    occurrenceCount: 2,
  },
  {
    id: "f-accepted",
    severity: "LOW",
    status: "ACCEPTED_RISK",
    title: "Accepted verbose errors",
    description: "Accepted risk",
    filePath: "src/d.ts",
    lineNumber: 7,
    codeSnippet: null,
    suggestion: null,
    category: "security",
    findingRef: "SEC-004",
    source: "LLM",
    acceptedRisk: { arId: "AR-7", title: "Known internal-only endpoint" },
    analyzerRun: null,
    lineageStatus: "CARRIED_OVER",
    firstSeenAt: previous,
    occurrenceCount: 2,
  },
  {
    id: "f-carried",
    severity: "MEDIUM",
    status: "OPEN",
    title: "Still present missing validation",
    description: "Carried over",
    filePath: "src/b.ts",
    lineNumber: 20,
    codeSnippet: null,
    suggestion: null,
    category: "security",
    findingRef: "SEC-002",
    source: "LLM",
    acceptedRisk: null,
    analyzerRun: null,
    lineageStatus: "CARRIED_OVER",
    firstSeenAt: previous,
    occurrenceCount: 3,
  },
  {
    id: "f-new",
    severity: "LOW",
    status: "OPEN",
    title: "Brand new issue",
    description: "New this run",
    filePath: "src/c.ts",
    lineNumber: 5,
    codeSnippet: null,
    suggestion: null,
    category: "security",
    findingRef: "SEC-003",
    source: "LLM",
    acceptedRisk: null,
    analyzerRun: null,
    lineageStatus: "NEW",
    firstSeenAt: now,
    occurrenceCount: 1,
  },
  {
    id: "f-fixed",
    severity: "MEDIUM",
    status: "FIXED",
    title: "Fixed hardcoded token",
    description: "User verified this as fixed",
    filePath: "src/e.ts",
    lineNumber: 9,
    codeSnippet: null,
    suggestion: null,
    category: "security",
    findingRef: "SEC-005",
    source: "LLM",
    acceptedRisk: null,
    analyzerRun: null,
    lineageStatus: "CARRIED_OVER",
    firstSeenAt: previous,
    occurrenceCount: 2,
  },
];

const emptyStatusSummary = {
  visibleByStatus: {
    OPEN: 0,
    RESOLVED: 0,
    FIXED: 0,
    ACCEPTED_RISK: 0,
    FALSE_POSITIVE: 0,
  },
  eligible: { markAllAsResolved: 0, recheckResolved: 0 },
};

async function expectTierOrder(page: Page) {
  const main = page.getByRole("main");
  const rows = main.locator('[id^="finding-"] > div > button[aria-expanded]');
  await expect(rows).toHaveCount(5);
  const names = await rows.allTextContents();
  const index = (title: string) => names.findIndex((text) => text.includes(title));
  const active = index("Still present missing validation");
  const accepted = index("Accepted verbose errors");
  const resolved = index("Resolved SQL injection");
  expect(active).toBeGreaterThanOrEqual(0);
  expect(active).toBeLessThan(accepted);
  expect(accepted).toBeLessThan(resolved);
  for (const [id, label] of [
    ["f-carried", "Active"], ["f-accepted", "Accepted risk"], ["f-resolved", "Resolved / Fixed"],
  ]) {
    const group = main.locator(`#finding-${id}`).locator("..");
    await expect(group.locator(":scope > div").first()).toHaveText(label);
  }
}

async function expectDimming(page: Page) {
  // A muted title preserves contrast on the rest of the row.
  const title = (name: string) => page.getByRole("main").getByText(name, { exact: true });
  const active = title("Still present missing validation");
  const accepted = title("Accepted verbose errors");
  const resolved = title("Resolved SQL injection");
  const color = (element: typeof active) => element.evaluate((el) => getComputedStyle(el).color);
  expect(await color(active)).not.toEqual(await color(accepted));
  expect(await color(accepted)).toEqual(await color(resolved));
}

const authState = process.env.E2E_AUTH_STATE;

test.describe("authenticated comparative report tiers", () => {
  test.use(authState ? { storageState: authState } : {});
  test.skip(
    !authState,
    "Set E2E_AUTH_STATE to a logged-in Playwright storageState file to run authenticated report tier E2E."
  );

  test("completed report keeps summary tiles and domain detail shows row tiers", async ({
    page, projectRoute,
  }) => {
    const { project, run } = projectRoute;
    await page.route(`**/api/projects/${project.id}/runs?**`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: [
            {
              ...run,
              status: "COMPLETED",
              overallGrade: "B",
              createdAt: now,
              completedAt: now,
              _count: { results: 1 },
            },
          ],
        }),
      });
    });

    await page.route(`**/api/runs/${run.id}/findings/status-summary`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(emptyStatusSummary),
      });
    });

    await page.route(`**/api/runs/${run.id}/findings?**`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: tierFindings }),
      });
    });

    await page.route(`**/api/runs/${run.id}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...run,
          status: "COMPLETED",
          failedPhase: null,
          retryCount: 0,
          engine: "claude_api",
          isSuperAdmin: false,
          overallGrade: "B",
          errorMessage: null,
          createdAt: now,
          startedAt: now,
          completedAt: now,
          currentPhase: null,
          refinementRun: {
            status: "COMPLETED",
            findingsInput: 4,
            findingsVisible: 4,
            findingsHidden: 0,
          },
          project: { ...project, _count: { auditRuns: 2 }, name: "Fixture App" },
          results: [
            {
              id: "result-security",
              createdAt: new Date("2026-05-09T00:00:00Z").toISOString(),
              grade: "B",
              score: 82,
              markdownRaw: "# Security",
              tokensUsed: 1200,
              durationMs: 120000,
              auditPrompt: { domain: "SECURITY", name: "Security" },
              _count: { findings: 5 },
              severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 2, INFO: 0 },
              sourceCounts: { LLM: 5, STATIC_ANALYZER: 0 },
              hiddenCount: 0,
            },
          ],
          staticAnalyzerRuns: [],
          costSummary,
          previousRunId: "run-prev",
          comparisonSummary: { resolvedCount: 1, carriedCount: 1, newCount: 1 },
        }),
      });
    });

    await page.goto(`/projects/${project.slug}/runs/${run.slug}`);
    await expect(page.getByText("Resolved since last", { exact: true })).toBeVisible();
    await expect(page.getByText("Still present", { exact: true })).toBeVisible();
    await expect(page.getByText("New this run", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: /Resolved since last run/i })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: /^Accepted risks$/i })).toHaveCount(0);

    await page.goto(`/projects/${project.slug}/runs/${run.slug}/domains/security`);
    await expect(page.getByRole("heading", { name: "Security" })).toBeVisible();
    await expectTierOrder(page);
    await expect(page.getByText("✨ New")).toBeVisible();
    await expect(page.locator("#finding-f-resolved button[aria-expanded]").getByText("Resolved", { exact: true })).toBeVisible();
    await expect(page.locator("#finding-f-fixed button[aria-expanded]").getByText("Fixed", { exact: true })).toBeVisible();
    await expect(page.getByText(/in 3 audits/)).toBeVisible();
    await expectDimming(page);
  });
});
