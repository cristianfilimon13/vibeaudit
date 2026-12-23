import { test as base, expect, type Page } from "@playwright/test";

type Fixtures = {
  cookielessPage: Page;
};

export const test = base.extend<Fixtures>({
  cookielessPage: async ({ browser, baseURL }, runFixture) => {
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    await runFixture(page);
    await context.close();
  },
});

export { expect };
