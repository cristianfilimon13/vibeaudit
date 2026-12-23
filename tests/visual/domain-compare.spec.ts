import { expect, test } from "@playwright/test";
import { fixture } from "@/../design-system/reference/domain-compare/fixture";

test.use({ colorScheme: "light" });

test("domain-compare matches its accepted baseline", async ({ page }) => {
  await page.goto("/visual-harness/domain-compare");

  await expect(page.getByRole("heading", { name: fixture.domainLabel, exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Result history", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Still there 7" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: new RegExp(fixture.firstFindingTitle) })).toBeVisible();
  await expect(page.getByText(/^Mark moved from/).filter({ visible: true })).toBeVisible();

  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await expect(page).toHaveScreenshot("domain-compare.png");
});
