import { expect, test, type Page } from "../fixtures/project-route";

const authState = process.env.E2E_AUTH_STATE;
const now = new Date("2026-06-15T00:00:00Z").toISOString();

test.use(authState ? { storageState: authState } : {});

function collectCspViolations(page: Page): string[] {
  const violations: string[] = [];

  page.on("console", (message) => {
    const text = message.text();
    if (
      /content security policy/i.test(text) ||
      /violates the following.*directive/i.test(text) ||
      /refused to .* because it violates/i.test(text)
    ) {
      violations.push(text);
    }
  });

  return violations;
}

async function expectDocumentCsp(page: Page, path: string) {
  const response = await page.goto(path);
  const csp = response?.headers()["content-security-policy"];

  expect(csp).toBeTruthy();
  expect(csp).toContain("script-src 'self' 'nonce-");
  // GitHub avatars are the only third-party origin; no sign-in or analytics
  // provider is allowed in.
  expect(csp?.match(/https?:\/\/[^\s;]+/g)).toEqual([
    "https://avatars.githubusercontent.com",
  ]);
  expect(csp).toContain("style-src 'self' 'unsafe-inline'");
  expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
}

async function expectNoCspViolations(violations: string[], since = 0) {
  await expect
    .poll(() => violations.slice(since), { timeout: 1_000 })
    .toEqual([]);
}

const dashboardData = {
  stats: {
    projects: 1,
    newProjectCount: 1,
    activeProjectCount: 1,
    projectNames: ["CSP Fixture"],
    runs: 1,
    runsPerDay: [
      { date: "2026-06-14T00:00:00.000Z", count: 0 },
      { date: now, count: 1 },
    ],
    openFindings: 1,
    openFindingsVsLastWeek: -1,
    openFindingsBySeverity: {
      CRITICAL: 0,
      HIGH: 1,
      MEDIUM: 0,
      LOW: 0,
      INFO: 0,
    },
  },
  recentRuns: [
    {
      id: "run-csp",
      status: "COMPLETED",
      retryCount: 0,
      overallGrade: "B",
      overallCleanupEffort: "M",
      completedAt: now,
      createdAt: now,
      startedAt: now,
      errorMessage: null,
      project: { id: "proj-csp", name: "CSP Fixture" },
      runNumber: 1,
      score: 82,
      findingCount: 1,
      severityCounts: {
        CRITICAL: 0,
        HIGH: 1,
        MEDIUM: 0,
        LOW: 0,
        INFO: 0,
      },
      durationMs: 90_000,
    },
  ],
  statusCounts: { COMPLETED: 1, RUNNING: 0, FAILED: 0 },
  allProjects: [{ id: "proj-csp", name: "CSP Fixture" }],
};

const projectDetail = {
  id: "proj-csp",
  name: "CSP Fixture",
  repoPath: "https://github.com/acme/csp-fixture",
  repoType: "github_app",
  installationId: "123",
  githubRepoId: "456",
  disconnectedAt: null,
  useByok: false,
  branch: "main",
  githubAppSlug: "example-app",
  repoStatus: "READY",
  promptGenerationStatus: "COMPLETED",
  promptGenerationError: null,
  graphIndexError: null,
  repoCloneError: null,
  latestScores: [
    {
      domain: "SECURITY",
      score: 82,
      grade: "B",
      cleanupEffort: "M",
      findingsCount: 1,
      severityCounts: {
        CRITICAL: 0,
        HIGH: 1,
        MEDIUM: 0,
        LOW: 0,
        INFO: 0,
      },
    },
  ],
  overallCleanupEffort: "M",
  latestCompletedRunId: "run-csp",
  auditEngineDefault: "claude_cli",
  isSuperAdmin: false,
  allowEngineSelect: false,
  budget: {
    currentSpend: 0,
    effectiveCap: 10,
    estimatedFullRunCost: 2,
  },
  auditRuns: [
    {
      id: "run-csp",
      status: "COMPLETED",
      overallGrade: "B",
      createdAt: now,
      completedAt: now,
    },
  ],
};

test.describe("nonce CSP", () => {
  test("public login page renders without CSP violations", async ({
    page,
  }) => {
    const violations = collectCspViolations(page);

    await expectDocumentCsp(page, "/auth/login");
    await expect(page.getByLabel("Email")).toBeVisible();
    await expectNoCspViolations(violations);
  });

  test("authenticated dashboard and project pages render without CSP violations", async ({
    page, projectRoute,
  }) => {
    test.skip(
      !authState,
      "Set E2E_AUTH_STATE to a logged-in Playwright storageState file to run authenticated CSP smoke tests."
    );

    const { project, run } = projectRoute;
    await page.route("**/api/dashboard", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(dashboardData),
      });
    });
    await page.route(`**/api/projects/${project.id}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...projectDetail, ...project, latestCompletedRunId: run.id }),
      });
    });
    await page.route(`**/api/projects/${project.id}/runs/estimate**`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          isFirstRun: false,
          estimatedTokens: 25_000,
          usdLow: 1,
          usdHigh: 2,
        }),
      });
    });

    const violations = collectCspViolations(page);

    await expectDocumentCsp(page, "/dashboard");
    await expect(page.getByRole("heading", { name: "CSP Fixture" })).toBeVisible();
    await expectNoCspViolations(violations);

    const afterDashboard = violations.length;
    await expectDocumentCsp(page, `/projects/${project.slug}`);
    await expect(page.getByRole("heading", { name: "CSP Fixture" })).toBeVisible();
    await expectNoCspViolations(violations, afterDashboard);
  });
});
