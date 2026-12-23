import { randomUUID } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { PrismaPg } from "@prisma/adapter-pg";
import bcrypt from "bcryptjs";
import { config as loadEnv } from "dotenv";
import { PrismaClient } from "../../src/generated/prisma";
import { sessionCookieNames } from "../../src/lib/auth/cookie-names";

// `/settings/api-keys` is a permanent redirect to the Integrations tab of
// `/settings`, and the tab survives a sign-in. The tab is the URL hash, which
// the server never sees: the proxy (no cookie) and the (dashboard) layout
// (invalid cookie) send the visitor to the login page without it. The browser
// keeps the fragment there, and the login form puts it back into the
// destination (src/lib/auth/login-destination.ts). The old page sits outside
// the (dashboard) group, so its 308 runs before the layout checks the session.
// The spec seeds its own user, so it needs no E2E_AUTH_STATE.
loadEnv({ path: ".env", quiet: true });

const connectionString = process.env.DATABASE_URL;
const prisma = connectionString
  ? new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  : null;

const password = "SettingsRedirect-123!";

let email: string;
let userId: string | undefined;

async function signInThroughTheForm(page: Page) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function pageWithInvalidSessionCookie(browser: Browser, baseURL: string | undefined) {
  if (!baseURL) throw new Error("baseURL is required");
  const context = await browser.newContext();
  await context.addCookies([
    {
      name: sessionCookieNames(process.env.AUTH_URL ?? process.env.NEXT_PUBLIC_APP_URL)
        .sessionToken,
      value: "not-a-session",
      url: baseURL,
    },
  ]);
  return { context, page: await context.newPage() };
}

async function expectIntegrationsTab(page: Page) {
  await expect(page).toHaveURL(/\/settings#integrations$/);
  await expect(page.getByRole("tab", { name: "Integrations" })).toHaveAttribute(
    "aria-selected",
    "true"
  );
}

test.describe("/settings/api-keys and the Integrations tab after sign-in", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({}, workerInfo) => {
    test.skip(
      workerInfo.project.name !== "no-auth",
      "Seeds and signs in its own user; one project is enough."
    );
    test.skip(!prisma, "DATABASE_URL is required to seed the redirect user.");
    if (!prisma) throw new Error("Prisma unavailable");

    // Login looks the user up by the lowercased email.
    email = `settings-redirect-${randomUUID().slice(0, 8)}@example.com`.toLowerCase();
    const user = await prisma.user.create({
      data: {
        email,
        name: "Settings Redirect",
        password: await bcrypt.hash(password, 10),
        emailVerified: new Date(),
      },
    });
    userId = user.id;
  });

  test.afterAll(async () => {
    if (!prisma) return;
    // deleteMany: no throw if a rerun or a failed create left nothing behind.
    if (userId) await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  test("(a) with a session, the old page answers 308 and lands on Integrations", async ({
    page,
  }) => {
    await page.goto("/auth/login");
    await signInThroughTheForm(page);
    // The dashboard sends a user with no project on to /projects/new.
    await page.waitForURL((url) => url.pathname !== "/auth/login");

    const response = await page.request.get("/settings/api-keys", { maxRedirects: 0 });
    expect(response.status()).toBe(308);
    expect(response.headers().location).toMatch(/\/settings#integrations$/);

    await page.goto("/settings/api-keys");
    await expectIntegrationsTab(page);
  });

  test("(b) without a cookie, sign-in lands on Integrations", async ({ page }) => {
    await page.goto("/settings#integrations");
    expect(new URL(page.url()).pathname).toBe("/auth/login");
    expect(new URL(page.url()).searchParams.get("callbackUrl")).toBe("/settings");

    await signInThroughTheForm(page);
    await expectIntegrationsTab(page);
  });

  test("(c) with an invalid session cookie, sign-in lands on Integrations", async ({
    browser,
    baseURL,
  }) => {
    const { context, page } = await pageWithInvalidSessionCookie(browser, baseURL);

    await page.goto("/settings#integrations");
    expect(new URL(page.url()).pathname).toBe("/auth/login");
    // The proxy lets the cookie through; the layout redirects without a callbackUrl.
    expect(new URL(page.url()).searchParams.get("callbackUrl")).toBeNull();

    await signInThroughTheForm(page);
    await expectIntegrationsTab(page);
    await context.close();
  });

  test("(d) the old email link, without a cookie, lands on Integrations", async ({
    page,
  }) => {
    await page.goto("/settings/api-keys");
    expect(new URL(page.url()).pathname).toBe("/auth/login");
    expect(new URL(page.url()).searchParams.get("callbackUrl")).toBe("/settings/api-keys");

    await signInThroughTheForm(page);
    await expectIntegrationsTab(page);
  });

  test("(e) the old email link, with an invalid session cookie, lands on Integrations", async ({
    browser,
    baseURL,
  }) => {
    const { context, page } = await pageWithInvalidSessionCookie(browser, baseURL);

    await page.goto("/settings/api-keys");
    expect(new URL(page.url()).pathname).toBe("/auth/login");
    // The 308 runs first, so the layout's redirect keeps the fragment.
    expect(new URL(page.url()).hash).toBe("#integrations");

    await signInThroughTheForm(page);
    await expectIntegrationsTab(page);
    await context.close();
  });
});
