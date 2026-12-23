import { expect, test, type Page } from "@playwright/test";

// A11y M-07 (2026-12-01 audit): at 320px the wizard kept its 180px sidebar
// beside the form, and the header actions did not shrink (WCAG 1.4.10).
test.use({ viewport: { width: 320, height: 800 } });

const REPO = {
  nameWithOwner: "acme/payments-service",
  stars: 12,
  updatedAt: "2026-11-22T00:00:00.000Z",
  defaultBranch: "main",
  language: "TypeScript",
  sizeKb: 1230,
  private: true,
};

const BARE_REPO = { ...REPO, nameWithOwner: "acme/web", stars: 0, updatedAt: null, language: null };

async function routeGithub(page: Page) {
  await page.route("**/api/projects/discover/github?*", (route) =>
    route.fulfill({ json: { repos: [REPO, BARE_REPO], hasMore: false } })
  );
  await page.route("**/api/projects/discover/detect", (route) =>
    route.fulfill({
      json: {
        name: "payments-service",
        branches: ["main"],
        languages: [{ name: "TypeScript", percent: 100 }],
        sizeKb: 1230,
      },
    })
  );
}

const LONG_FOLDER = "customer-portal-monorepo-with-a-long-name";

async function routeFilesystem(page: Page) {
  await page.route("**/api/projects/discover/filesystem*", (route) =>
    route.fulfill({
      json: {
        root: "/srv/code",
        path: "/srv/code",
        parent: null,
        entries: [
          { name: LONG_FOLDER, path: `/srv/code/${LONG_FOLDER}`, isGitRepo: true },
        ],
        truncated: false,
      },
    })
  );
}

/** What does not fit: a page that scrolls sideways, or a control cut off by its box. */
async function overflow(page: Page) {
  return page.evaluate(() => {
    const main = document.getElementById("main")!;
    const problems: string[] = [];
    if (main.scrollWidth > main.clientWidth) {
      problems.push(`main scrolls sideways: ${main.scrollWidth} > ${main.clientWidth}`);
    }
    for (const el of main.querySelectorAll<HTMLElement>("a, button, input, select, textarea, h1, h2, p")) {
      const box = el.getBoundingClientRect();
      if (box.width === 0 || el.closest(".sr-only")) continue;
      if (box.left < 0 || box.right > window.innerWidth) {
        const name = el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 40);
        problems.push(`${el.tagName} "${name}": ${Math.round(box.left)}-${Math.round(box.right)}`);
      }
    }
    return problems;
  });
}

test("the wizard fits in 320px on every step", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "storageState", "The wizard needs a session.");
  await routeGithub(page);

  await page.goto("/projects/new");
  await expect(page.getByRole("heading", { name: "Pick a source" })).toBeVisible();
  expect(await overflow(page)).toEqual([]);

  await page.locator('button[data-source="github_pat"]').click();
  const name = page.getByText("acme/payments-service");
  await expect(name).toBeVisible();
  expect(await overflow(page)).toEqual([]);
  // The row keeps room for the name: it is how the user tells the repositories apart.
  expect((await name.boundingBox())!.width).toBeGreaterThan(100);

  // A dash says nothing without its column header, which this width hides.
  await expect(page.getByText("—", { exact: true }).filter({ visible: true })).toHaveCount(0);

  await name.click();
  await expect(page.getByRole("heading", { level: 2 }).first()).toBeVisible();
  await expect(page.getByText("Step 3 of 3")).toBeVisible();
  expect(await overflow(page)).toEqual([]);
});

test("the folder step fits in 320px", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "storageState", "The wizard needs a session.");
  await routeFilesystem(page);

  await page.goto("/projects/new");
  const source = page.locator('button[data-source="filesystem"]');
  test.skip(await source.isDisabled(), "This instance has no filesystem source.");
  await source.click();

  await expect(page.getByText(LONG_FOLDER)).toBeVisible();
  expect(await overflow(page)).toEqual([]);
});
