import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PrismaPg } from "@prisma/adapter-pg";
import { config as loadEnv } from "dotenv";
import { PrismaClient } from "../../src/generated/prisma";

// Registration on an instance that already has its admin, end to
// end against the dev server. The global setup seeds a user, so the instance
// is never empty here: the first-account flow itself runs in
// tests/db/auth/oauth-bootstrap.test.ts and tests/components/auth-first-account.test.tsx.
// Needs the dev server without ALLOW_SIGNUP=true (the default). No session:
// listed in publicOnlySpecs, it runs only in the no-auth project, which also
// keeps it at two POSTs per run under the register rate limit (20 per 15 min).
loadEnv({ path: ".env", quiet: true });

const connectionString = process.env.DATABASE_URL;
const prisma = connectionString
  ? new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  : null;

// The user tests/e2e/fixtures/auth.setup.ts seeds.
const registeredEmail = process.env.E2E_AUTH_EMAIL ?? "e2e-project-flow@example.com";
const strangerDomain = "@first-account-bootstrap.test";

test.describe("registration on an instance that has its admin", () => {
  test.afterAll(async () => {
    // A 403 creates nothing. This only cleans up after a server that runs
    // with ALLOW_SIGNUP=true, where the POST below would create a row.
    await prisma?.user.deleteMany({ where: { email: { endsWith: strangerDomain } } });
    await prisma?.$disconnect();
  });

  test("/auth/register sends a visitor to the login form, which offers no registration", async ({
    page,
  }) => {
    await page.goto("/auth/register");

    expect(new URL(page.url()).pathname).toBe("/auth/login");
    await expect(page.getByRole("button", { name: /^Sign in$/ })).toBeVisible();
    await expect(page.getByText("Create the first account")).toHaveCount(0);
    await expect(page.locator('a[href="/auth/register"]')).toHaveCount(0);
  });

  // The closed check must run before the email check, or
  // the API answers 400 for a registered email and 403 for any other.
  test("POST /api/auth/register gives a registered email and a new one the same 403", async ({
    request,
  }) => {
    test.skip(!prisma, "DATABASE_URL is required to check that no row was created");
    const strangerEmail = `stranger-${randomUUID()}${strangerDomain}`;

    const newEmail = await request.post("/api/auth/register", {
      data: { name: "Stranger", email: strangerEmail, password: "stranger-password" },
    });
    const knownEmail = await request.post("/api/auth/register", {
      data: {
        name: "Stranger",
        email: registeredEmail.toUpperCase(),
        password: "stranger-password",
      },
    });

    expect(newEmail.status()).toBe(403);
    expect(await newEmail.json()).toEqual({ error: "SIGNUP_CLOSED" });
    expect(knownEmail.status()).toBe(403);
    expect(await knownEmail.json()).toEqual({ error: "SIGNUP_CLOSED" });
    expect(await prisma?.user.count({ where: { email: strangerEmail } })).toBe(0);
  });

  test("/auth/error?reason=signup_closed explains the refusal and links back to sign in", async ({
    page,
  }) => {
    await page.goto("/auth/error?reason=signup_closed");

    await expect(page.getByText("Registration is closed on this instance")).toBeVisible();
    await page.getByRole("link", { name: "Return to sign in" }).click();
    await expect(page).toHaveURL(/\/auth\/login$/);
  });

  // The verification page is gone and no longer public: an old link from a
  // verification email reaches the proxy's sign-in redirect.
  test("an old email-verification link lands on the login form", async ({ page }) => {
    await page.goto("/auth/verify-email?token=old-token");

    expect(new URL(page.url()).pathname).toBe("/auth/login");
    await expect(page.getByRole("button", { name: /^Sign in$/ })).toBeVisible();
  });
});
