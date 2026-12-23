import { expect, test, type Page } from "../fixtures/project-route";

const authState = process.env.E2E_AUTH_STATE;

// The storageState project already supplies the login when there is no override.
test.use(authState ? { storageState: authState } : {});

async function mockFinding(
  page: Page,
  project: { id: string; slug: string },
  run: { id: string; slug: string },
  details: { description?: string; codeSnippet?: string; suggestion?: string } = {},
) {
  await page.route(`**/api/runs/${run.id}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...run,
        createdAt: new Date("2026-05-09T00:00:00Z").toISOString(),
        project: { ...project, _count: { auditRuns: 2 }, name: "Fixture App" },
        results: [
          {
            id: "result-security",
            createdAt: new Date("2026-05-09T00:00:00Z").toISOString(),
            grade: "C",
            score: 74,
            markdownRaw: "",
            auditPrompt: { domain: "SECURITY", name: "Security" },
            severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 },
          },
        ],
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
            id: "finding-e2e",
            severity: "HIGH",
            status: "OPEN",
            title: "Missing auth check",
            description: "The endpoint trusts caller input.",
            filePath: "src/app/api/example/route.ts",
            lineNumber: 12,
            codeSnippet: "export async function POST(req) { return save(req); }",
            suggestion: "Check the authenticated session before saving.",
            findingRef: "SEC-001",
            ...details,
          },
        ],
      }),
    });
  });
}

test("a long finding's actions are reachable by scrolling a phone screen", async ({
  page, projectRoute: { project, run },
}) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await mockFinding(page, project, run, {
    description: "The endpoint trusts caller input. ".repeat(110),
    codeSnippet: "save(request);\n".repeat(90),
    suggestion: "check(request);\n".repeat(90),
  });
  await page.goto(`/projects/${project.slug}/runs/${run.slug}/domains/security`);
  const toggle = page.getByRole("button", { name: /Missing auth check/ });
  await toggle.click();
  const action = page.getByRole("button", { name: /Re-check this finding/i });
  await expect(action).toBeAttached();
  await expect.poll(async () => (await action.boundingBox())?.y).toBeGreaterThan(1200);
  // A locator click can scroll an overflow-hidden ancestor that a user cannot.
  // Use only wheel input and check that the button itself receives pointer events.
  await page.mouse.move(150, 360);
  await expect.poll(async () => {
    const reached = await action.evaluate((button) => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return y > 0 && y + height < window.innerHeight &&
        button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    });
    if (!reached) await page.mouse.wheel(0, 360);
    return reached;
  }, { intervals: [100], timeout: 10_000 }).toBe(true);
  await expect(action).toBeInViewport({ ratio: 0.95 });
  await toggle.click();
  await expect(action).toHaveCount(0);
  const detailsId = await toggle.getAttribute("aria-controls");
  await expect(page.locator(`[id="${detailsId}"]`)).toHaveCSS("height", "0px");
});

test("domain detail expands a finding and re-checks it", async ({ page, projectRoute }) => {
  const { project, run } = projectRoute;
  await mockFinding(page, project, run);
  await page.route(`**/api/runs/${run.id}/rescan`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      // Real API contract: uppercase verdict, findingId, cited evidence on FIXED.
      body: JSON.stringify({
        results: [
          {
            findingId: "finding-e2e",
            verdict: "FIXED",
            confidence: "HIGH",
            reasoning: "Auth check added at the call-site",
            evidence: { file: "src/app/api/example/route.ts", line: 13, quote: "await getAuthSession()" },
          },
        ],
      }),
    });
  });

  await page.goto(`/projects/${project.slug}/runs/${run.slug}/domains/security#finding-finding-e2e`);
  await expect(page.getByRole("heading", { name: "Security" })).toBeVisible();
  await expect(page.getByText("What&apos;s wrong")).toHaveCount(0);
  await expect(page.getByText("What's wrong")).toBeVisible();

  await page.getByRole("button", { name: /Re-check this finding/i }).click();
  await expect(page.getByText(/Verdict: FIXED/i)).toBeVisible();
});

test("re-check that stays unfixed surfaces the honest cross-file guidance", async ({ page, projectRoute }) => {
  const { project, run } = projectRoute;
  await page.route(`**/api/runs/${run.id}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...run,
        createdAt: new Date("2026-05-09T00:00:00Z").toISOString(),
        project: { ...project, _count: { auditRuns: 2 }, name: "Fixture App" },
        results: [
          {
            id: "result-security",
            createdAt: new Date("2026-05-09T00:00:00Z").toISOString(),
            grade: "C",
            score: 74,
            markdownRaw: "",
            auditPrompt: { domain: "SECURITY", name: "Security" },
            severityCounts: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, INFO: 0 },
          },
        ],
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
            id: "finding-e2e",
            severity: "HIGH",
            status: "OPEN",
            title: "Missing auth check",
            description: "The endpoint trusts caller input.",
            filePath: "src/app/api/example/route.ts",
            lineNumber: 12,
            codeSnippet: "export async function POST(req) { return save(req); }",
            suggestion: "Check the authenticated session before saving.",
            findingRef: "SEC-001",
          },
        ],
      }),
    });
  });
  await page.route(`**/api/runs/${run.id}/rescan`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        results: [
          { findingId: "finding-e2e", verdict: "STILL_PRESENT", confidence: "LOW", reasoning: "Unchanged", evidence: null },
        ],
      }),
    });
  });

  await page.goto(`/projects/${project.slug}/runs/${run.slug}/domains/security#finding-finding-e2e`);
  await page.getByRole("button", { name: /Re-check this finding/i }).click();
  await expect(page.getByText(/re-run the full audit for this domain/i)).toBeVisible();
});
