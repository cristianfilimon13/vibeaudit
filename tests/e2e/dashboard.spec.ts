import { expect, test } from "./fixtures";

test("loads the authenticated dashboard with stored state", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "storageState", "Authed smoke uses stored auth state.");

  await page.goto("/dashboard");

  await expect(page).toHaveURL(/\/dashboard/);
  await expect(page.getByLabel("Email")).toHaveCount(0);
});
