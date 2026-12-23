import { expect, test } from "../fixtures/project-route";

const authState = process.env.E2E_AUTH_STATE;

test.use(authState ? { storageState: authState } : {});
test.skip(
  !authState,
  "Set E2E_AUTH_STATE to a logged-in Playwright storageState file to run redesign authenticated smoke tests."
);

test("domain detail filters static analyzer findings", async ({ page, projectRoute }) => {
  const { project, run } = projectRoute;
  await page.route(`**/api/runs/${run.id}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...run,
        createdAt: new Date("2026-05-15T00:00:00Z").toISOString(),
        project: { ...project, _count: { auditRuns: 2 }, name: "Static Fixture" },
        results: [
          {
            id: "result-deps",
            createdAt: new Date("2026-05-09T00:00:00Z").toISOString(),
            grade: "B",
            score: 82,
            markdownRaw: "",
            auditPrompt: { domain: "DEPENDENCIES", name: "Dependencies" },
            severityCounts: {
              CRITICAL: 0,
              HIGH: 1,
              MEDIUM: 1,
              LOW: 0,
              INFO: 0,
            },
            sourceCounts: { LLM: 1, STATIC_ANALYZER: 1 },
          },
        ],
        staticAnalyzerRuns: [
          {
            id: "sar-1",
            analyzerId: "dependencies.readonly",
            analyzerVersion: "1",
            status: "COMPLETED",
            durationMs: 9,
            findingsCreated: 1,
            errorMessage: null,
          },
        ],
      }),
    });
  });

  await page.route(`**/api/runs/${run.id}/findings?**`, async (route) => {
    const url = new URL(route.request().url());
    const staticOnly = url.searchParams.get("source") === "STATIC_ANALYZER";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [
          {
            id: "static-finding",
            severity: "HIGH",
            status: "OPEN",
            source: "STATIC_ANALYZER",
            title: "Dependencies are declared without a committed lockfile",
            description: "Static dependency analyzer found lockfile drift.",
            filePath: "package.json",
            lineNumber: 3,
            codeSnippet: null,
            suggestion: "Commit the lockfile.",
            findingRef: "dependencies.readonly:dependency-lockfile.missing",
            analyzerRun: {
              analyzerId: "dependencies.readonly",
              analyzerVersion: "1",
              status: "COMPLETED",
              durationMs: 9,
            },
          },
          ...(staticOnly ? [] : [
            {
              id: "llm-finding",
              severity: "MEDIUM",
              status: "OPEN",
              source: "LLM",
              title: "Review dependency upgrade cadence",
              description: "The LLM found slow dependency review cadence.",
              filePath: "package.json",
              lineNumber: 4,
              codeSnippet: null,
              suggestion: "Schedule dependency reviews.",
              findingRef: "M-01",
              analyzerRun: null,
            },
          ]),
        ],
      }),
    });
  });

  await page.goto(
    `/projects/${project.slug}/runs/${run.slug}/domains/dependencies`
  );
  await expect(page.getByRole("heading", { name: "Dependencies" })).toBeVisible();

  await expect(page.getByRole("main").getByText("Review dependency upgrade cadence")).toBeVisible();
  await page.getByRole("button", { name: "Static" }).click();
  await expect(page.getByRole("main").getByText("Review dependency upgrade cadence")).toHaveCount(0);

  await expect(page.getByText("Static analyzer")).toBeVisible();
  await expect(page.getByText("dependencies.readonly@1")).toBeVisible();
  await expect(
    page.getByRole("main").getByText("Dependencies are declared without a committed lockfile")
  ).toBeVisible();
});

test("run streams static findings and the domain filters by source", async ({ page, projectRoute }) => {
  const { project, run } = projectRoute;
  const requestedSources: string[] = [];

  await page.route(`**/api/runs/${run.id}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...run,
        status: "RUNNING",
        engine: "claude_sdk",
        isSuperAdmin: false,
        overallGrade: null,
        errorMessage: null,
        createdAt: new Date("2026-05-15T00:00:00Z").toISOString(),
        completedAt: null,
        currentPhase: 2,
        project: { ...project, _count: { auditRuns: 2 }, name: "Static Fixture" },
        results: [
          {
            id: "result-deps",
            createdAt: new Date("2026-05-09T00:00:00Z").toISOString(),
            grade: "B",
            score: 82,
            markdownRaw: "Dependencies report",
            tokensUsed: 1200,
            durationMs: 900,
            auditPrompt: { domain: "DEPENDENCIES", name: "Dependencies" },
            _count: { findings: 2 },
            severityCounts: {
              CRITICAL: 0,
              HIGH: 1,
              MEDIUM: 1,
              LOW: 0,
              INFO: 0,
            },
            sourceCounts: { LLM: 1, STATIC_ANALYZER: 1 },
          },
        ],
        staticAnalyzerRuns: [
          {
            id: "sar-1",
            analyzerId: "dependencies.readonly",
            analyzerVersion: "1",
            status: "COMPLETED",
            durationMs: 9,
            findingsCreated: 1,
            errorMessage: null,
          },
        ],
      }),
    });
  });

  await page.route(`**/api/runs/${run.id}/findings?**`, async (route) => {
    const url = new URL(route.request().url());
    requestedSources.push(url.searchParams.get("source") ?? "all");

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [
          {
            id: "static-finding",
            severity: "HIGH",
            status: "OPEN",
            source: "STATIC_ANALYZER",
            title: "Dependencies are declared without a committed lockfile",
            description: "Static dependency analyzer found lockfile drift.",
            filePath: "package.json",
            lineNumber: 3,
            codeSnippet: null,
            suggestion: "Commit the lockfile.",
            category: "Dependencies",
            findingRef: "dependencies.readonly:dependency-lockfile.missing",
            acceptedRisk: null,
            analyzerRun: {
              analyzerId: "dependencies.readonly",
              analyzerVersion: "1",
              status: "COMPLETED",
              durationMs: 9,
            },
          },
        ],
      }),
    });
  });

  await page.goto(`/projects/${project.slug}/runs/${run.slug}`);
  await expect(page.getByRole("heading", { name: "Live stream" })).toBeVisible();
  await expect(page.getByRole("main").getByText("Dependencies are declared without a committed lockfile")).toBeVisible();

  // The live feed includes every source. Filtering is available on domain detail.
  await page.goto(`/projects/${project.slug}/runs/${run.slug}/domains/dependencies`);

  await page.getByRole("button", { name: "Static" }).click();

  await expect
    .poll(() => requestedSources.includes("STATIC_ANALYZER"))
    .toBe(true);
  await expect(
    page.getByRole("main").getByText("Dependencies are declared without a committed lockfile")
  ).toBeVisible();
});
