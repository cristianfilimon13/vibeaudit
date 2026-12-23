import { expect, test } from "../fixtures/project-route";

const authState = process.env.E2E_AUTH_STATE;

test.use(authState ? { storageState: authState } : {});
test.skip(
  !authState,
  "Set E2E_AUTH_STATE to a logged-in Playwright storageState file to run redesign authenticated smoke tests."
);

test("compare flow selects latest vs previous, opens diff, then drills into a domain", async ({ page, projectRoute }) => {
  const { project, run, previous } = projectRoute;
  const now = new Date("2026-05-09T00:00:00Z").toISOString();

  await page.route(`**/api/projects/${project.id}/runs?**`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [
          { ...run, status: "COMPLETED", overallGrade: "B", createdAt: now, completedAt: now, _count: { results: 16 } },
          { ...previous, status: "COMPLETED", overallGrade: "C", createdAt: now, completedAt: now, _count: { results: 16 } },
        ],
      }),
    });
  });
  await page.route(`**/api/runs/${run.id}/compare/${previous.id}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        currentRun: { ...run, overallGrade: "B", completedAt: now },
        previousRun: { ...previous, overallGrade: "C", completedAt: now },
        gradeChanges: [
          {
            domain: "SECURITY",
            currentGrade: "B",
            previousGrade: "C",
            currentScore: 84,
            previousScore: 73,
          },
        ],
        summary: { newCount: 2, resolvedCount: 5 },
      }),
    });
  });
  await page.route(`**/api/runs/${run.id}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...run,
        createdAt: now,
        project: { ...project, name: "Fixture App", _count: { auditRuns: 2 } },
        results: [
          {
            id: "result-security",
            createdAt: new Date("2026-05-09T00:00:00Z").toISOString(),
            grade: "B",
            score: 84,
            markdownRaw: "",
            auditPrompt: { domain: "SECURITY", name: "Security" },
            severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 },
          },
        ],
      }),
    });
  });
  await page.route(`**/api/runs/${run.id}/findings?**`, async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ data: [] }) });
  });

  await page.goto(`/projects/${project.slug}/compare`);
  await page.getByRole("button", { name: /Latest vs previous/i }).click();
  await page.getByRole("button", { name: /^Compare run #\d+ vs run #\d+$/i }).click();

  await expect(page).toHaveURL(`/projects/${project.slug}/compare/${run.slug}/${previous.slug}`);
  await expect(page.getByRole("heading", { name: `Run #${run.id.slice(-5)} vs. Run #${previous.id.slice(-5)}` })).toBeVisible();
  await expect(page.getByText("Security")).toBeVisible();

  const detail = `/projects/${project.slug}/runs/${run.slug}/domains/security`;
  await page.locator(`a[href="${detail}"]`).click();
  await expect(page).toHaveURL(detail);
  await expect(page.getByRole("heading", { name: "Security" })).toBeVisible();
});
