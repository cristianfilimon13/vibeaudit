import { costSummary, expect, test } from "../fixtures/project-route";

const authState = process.env.E2E_AUTH_STATE;

test.use(authState ? { storageState: authState } : {});
test.skip(
  !authState,
  "Set E2E_AUTH_STATE to a logged-in Playwright storageState file to run redesign authenticated smoke tests."
);

const emptyCounts = {
  OPEN: 0,
  RESOLVED: 0,
  FIXED: 0,
  ACCEPTED_RISK: 0,
  FALSE_POSITIVE: 0,
};

test("report header marks visible findings resolved and re-checks resolved findings", async ({ page, projectRoute }) => {
  const { project, run } = projectRoute;
  let markResolvedPosts = 0;
  let recheckPosts = 0;
  let summary = {
    visibleByStatus: { ...emptyCounts, OPEN: 4, RESOLVED: 0 },
    eligible: { markAllAsResolved: 4, recheckResolved: 0 },
  };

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
        createdAt: new Date("2026-05-09T00:00:00Z").toISOString(),
        startedAt: new Date("2026-05-09T00:00:00Z").toISOString(),
        completedAt: new Date("2026-05-09T00:08:00Z").toISOString(),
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
            _count: { findings: 4 },
            severityCounts: { CRITICAL: 0, HIGH: 2, MEDIUM: 2, LOW: 0, INFO: 0 },
            sourceCounts: { LLM: 4, STATIC_ANALYZER: 0 },
            hiddenCount: 0,
          },
        ],
        staticAnalyzerRuns: [],
        costSummary,
      }),
    });
  });

  await page.route(`**/api/runs/${run.id}/findings/status-summary`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(summary),
    });
  });

  await page.route(`**/api/runs/${run.id}/findings/mark-resolved`, async (route) => {
    markResolvedPosts += 1;
    summary = {
      visibleByStatus: { ...emptyCounts, OPEN: 0, RESOLVED: 4 },
      eligible: { markAllAsResolved: 0, recheckResolved: 4 },
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ updated: 4, summary }),
    });
  });

  await page.route(`**/api/runs/${run.id}/rescan`, async (route) => {
    recheckPosts += 1;
    summary = {
      visibleByStatus: { ...emptyCounts, FIXED: 2, OPEN: 2 },
      eligible: { markAllAsResolved: 2, recheckResolved: 0 },
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        checked: 4,
        verified: 2,
        regressed: 1,
        partial: 1,
        skipped: 0,
        results: [],
        summary,
      }),
    });
  });

  await page.route(`**/api/runs/${run.id}/findings?**`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [
          {
            id: "finding-1",
            severity: "HIGH",
            status: "OPEN",
            title: "Missing auth check",
            description: "The endpoint trusts caller input.",
            filePath: "src/app/api/example/route.ts",
            lineNumber: 12,
            codeSnippet: "export async function POST(req) { return save(req); }",
            suggestion: "Check the authenticated session before saving.",
            category: "Security",
            findingRef: "SEC-001",
            source: "LLM",
            acceptedRisk: null,
            analyzerRun: null,
          },
        ],
      }),
    });
  });

  await page.goto(`/projects/${project.slug}/runs/${run.slug}`);

  const menu = page.getByRole("button", { name: "Bulk actions" });
  const mark = page.getByRole("menuitem", { name: /Mark all as resolved/ });
  const recheck = page.getByRole("menuitem", { name: /Re-check resolved/ });
  await menu.click();
  await expect(mark).toBeEnabled();
  await expect(page.getByText("4 visible open findings")).toBeVisible();
  await expect(recheck).toBeDisabled();
  await expect(page.getByText("Scans only resolved findings")).toBeVisible();

  await mark.click();
  await expect(page.getByText("Mark all as resolved?")).toBeVisible();
  await expect(page.getByText(/will be marked as resolved/i)).toBeVisible();
  await page.getByRole("button", { name: "Mark 4 as resolved" }).click();

  await expect.poll(() => markResolvedPosts).toBe(1);
  await expect(page.getByText("4 findings ready to re-check")).toBeVisible();
  await menu.click();
  await expect(mark).toBeDisabled();
  await expect(recheck).toBeEnabled();
  await expect(page.getByText("4 resolved findings only")).toBeVisible();

  await recheck.click();
  await expect(page.getByText("Re-check resolved findings?")).toBeVisible();
  await expect(page.getByText(/scans only visible resolved findings/i)).toBeVisible();
  await expect(page.getByText(/runs on the audit engine/i)).toBeVisible();
  await page.getByRole("button", { name: "Re-check 4 resolved" }).click();

  await expect.poll(() => recheckPosts).toBe(1);
  await expect(page.getByText("2 fixed · 1 reopened · 1 partial · 0 skipped")).toBeVisible();
  await menu.click();
  await expect(recheck).toBeDisabled();
});
