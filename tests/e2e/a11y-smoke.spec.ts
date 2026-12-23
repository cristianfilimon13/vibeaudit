import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const now = new Date("2026-06-15T00:00:00Z").toISOString();

const dashboardData = {
  stats: {
    projects: 1,
    newProjectCount: 0,
    activeProjectCount: 1,
    projectNames: ["A11y Fixture"],
    runs: 1,
    runsPerDay: [
      { date: "2026-06-14T00:00:00.000Z", count: 0 },
      { date: now, count: 1 },
    ],
    openFindings: 0,
    openFindingsVsLastWeek: 0,
    openFindingsBySeverity: {
      CRITICAL: 0,
      HIGH: 0,
      MEDIUM: 0,
      LOW: 0,
      INFO: 0,
    },
  },
  recentRuns: [
    {
      id: "run-a11y",
      slug: "run-1",
      status: "COMPLETED",
      retryCount: 0,
      overallGrade: "A",
      overallCleanupEffort: "S",
      completedAt: now,
      createdAt: now,
      startedAt: now,
      errorMessage: null,
      project: { id: "proj-a11y", slug: "a11y-fixture", name: "A11y Fixture" },
      runNumber: 1,
      score: 94,
      findingCount: 0,
      severityCounts: {
        CRITICAL: 0,
        HIGH: 0,
        MEDIUM: 0,
        LOW: 0,
        INFO: 0,
      },
      durationMs: 90_000,
    },
  ],
  statusCounts: { COMPLETED: 1, RUNNING: 0, FAILED: 0 },
  allProjects: [{ id: "proj-a11y", name: "A11y Fixture" }],
};

async function runAxe(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
}

test.describe("accessibility smoke", () => {
  test("authenticated dashboard has no axe violations after data loads", async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "storageState",
      "Authenticated dashboard smoke runs under the storageState project."
    );

    await page.route("**/api/dashboard", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(dashboardData),
      });
    });

    await page.goto("/dashboard");
    await expect(
      page.getByRole("heading", { name: "Dashboard" })
    ).toBeAttached();
    await expect(
      page.getByRole("heading", { name: "A11y Fixture" })
    ).toBeVisible();

    await runAxe(page);
  });
});
