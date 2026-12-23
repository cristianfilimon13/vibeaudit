import { expect, test } from "../fixtures";
import { DOMAIN_ORDER } from "../../../src/lib/domain-labels";

// The dashboard shell is `h-screen`: only <main> scrolls, the document never
// does. An absolutely positioned element inside <main> with no positioned
// ancestor (an `sr-only` span, for example) takes the viewport as its
// containing block. <main>'s overflow then does not clip it, and it stretches
// the document below the shell: a band of empty page under the app.
//
// The project page triggers it: each zero count in the Domains table renders
// an `sr-only` "0". The count columns show only when the table is at least
// 620px wide, so the viewport must be wide.
test.use({ viewport: { width: 2000, height: 1110 } });

test("the document does not scroll past the dashboard shell", async ({ page }) => {
  const now = new Date().toISOString();
  await page.route(/\/api\/projects\/[^/?]+$/, async (route) => {
    const response = await route.fetch();
    const project = await response.json();
    project.latestScores = DOMAIN_ORDER.map((domain) => ({
      domain,
      score: 70,
      grade: "C",
      cleanupEffort: "M",
      findingsCount: 10,
      severityCounts: { CRITICAL: 0, HIGH: 0, MEDIUM: 6, LOW: 4, INFO: 0 },
    }));
    project.liveGrade = { grade: "C", score: 70, cleanupEffort: "M", allClear: false };
    project.latestCompletedRunId = "run-shell-scroll";
    project.auditRuns = [
      {
        id: "run-shell-scroll",
        slug: "1",
        status: "COMPLETED",
        engine: "claude_cli",
        engineModel: null,
        overallGrade: "C",
        overallGradeRefined: "C",
        createdAt: now,
        completedAt: now,
      },
    ];
    await route.fulfill({ response, json: project });
  });

  await page.goto("/projects/e2e-auth-smoke");
  await expect(page.getByRole("heading", { name: "Domains" })).toBeVisible();
  // The count columns must render, or the test proves nothing.
  await expect(page.locator("#main td .sr-only").first()).toBeAttached();

  const scroll = await page.evaluate(() => ({
    document: document.scrollingElement!.scrollHeight,
    viewport: window.innerHeight,
    main: document.getElementById("main")!.scrollHeight,
  }));

  // <main> has more content than fits, so the page really has something to scroll.
  expect(scroll.main).toBeGreaterThan(scroll.viewport);
  expect(scroll.document).toBe(scroll.viewport);
});
