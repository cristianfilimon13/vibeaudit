import { randomUUID } from "node:crypto";
import { expect, test, type Browser, type BrowserContext } from "@playwright/test";
import { PrismaPg } from "@prisma/adapter-pg";
import bcrypt from "bcryptjs";
import { config as loadEnv } from "dotenv";
import { PrismaClient } from "../../src/generated/prisma";

// The seams between components, end to end against the dev server:
// the sidebar search hands its query to the Projects page search;
// the phone shell is mounted in the real dashboard layout;
// Sign out in Settings ends the session. The component tests
// drive each side against a mock of the other. The spec seeds its own user and
// signs in once: the proxy allows 200 /api/auth requests per IP per 15 minutes.
loadEnv({ path: ".env", quiet: true });

const connectionString = process.env.DATABASE_URL;
const prisma = connectionString
  ? new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  : null;

const password = "HonestUi-123!";

let email: string;
let userId: string;
let session: Awaited<ReturnType<BrowserContext["storageState"]>>;

async function signedInPage(browser: Browser, viewport?: { width: number; height: number }) {
  const context = await browser.newContext({ storageState: session, viewport });
  return { context, page: await context.newPage() };
}

test.describe("honest UI flows", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({}, workerInfo) => {
    test.skip(
      workerInfo.project.name !== "no-auth",
      "Seeds and signs in its own user; one project is enough."
    );
    if (!prisma) {
      test.skip(true, "DATABASE_URL is required to seed the test user.");
      return;
    }

    // Login looks the user up by the lowercased email.
    email = `honest-ui-${randomUUID().slice(0, 8)}@example.com`.toLowerCase();
    const user = await prisma.user.create({
      data: {
        email,
        name: "Honest UI",
        password: await bcrypt.hash(password, 10),
        emailVerified: new Date(),
      },
    });
    userId = user.id;
    for (const name of ["Alpha API", "Beta Web"]) {
      await prisma.project.create({
        data: {
          userId,
          name,
          slug: name.toLowerCase().replace(" ", "-"),
          repoPath: `/tmp/vibeaudit-e2e-${name.toLowerCase().replace(" ", "-")}`,
          repoType: "filesystem",
        },
      });
    }
  });

  test.afterAll(async () => {
    if (!prisma) return;
    // Projects cascade from the user.
    if (userId) await prisma.user.delete({ where: { id: userId } });
    await prisma.$disconnect();
  });

  test("signs in once", async ({ page }) => {
    await page.goto("/auth/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(/\/dashboard$/);
    session = await page.context().storageState();
  });

  test("the sidebar search hands its query to the Projects page, which filters on it", async ({
    browser,
  }) => {
    const { context, page } = await signedInPage(browser);
    await page.goto("/dashboard");

    const sidebar = page.getByRole("complementary", { name: "Project context" });
    const search = sidebar.getByRole("textbox", { name: "Search projects" });
    // The page listens for the shortcut only after hydration; an earlier key press is lost.
    await expect(async () => {
      await page.keyboard.press("ControlOrMeta+k");
      await expect(search).toBeFocused({ timeout: 500 });
    }).toPass({ timeout: 10_000 });

    await search.fill("alpha");
    await expect(sidebar.getByRole("link", { name: /Alpha API/ })).toBeVisible();
    await expect(sidebar.getByRole("link", { name: /Beta Web/ })).toHaveCount(0);

    await search.press("Enter");
    await page.waitForURL(/\/projects\?search=alpha$/);

    const main = page.getByRole("main");
    await expect(main.getByText("Alpha API", { exact: true })).toBeVisible();
    await expect(main.getByText("Beta Web", { exact: true })).toHaveCount(0);
    await context.close();
  });

  test("a sidebar search with no recent match leads to the no-match state, and clearing it lists all", async ({
    browser,
  }) => {
    const { context, page } = await signedInPage(browser);
    await page.goto("/dashboard");

    const sidebar = page.getByRole("complementary", { name: "Project context" });
    await sidebar.getByRole("textbox", { name: "Search projects" }).fill("zzzz");
    await expect(sidebar.getByText("No recent project matches.")).toBeVisible();

    await sidebar.getByRole("link", { name: 'Search all projects for "zzzz"' }).click();
    await page.waitForURL(/\/projects\?search=zzzz$/);

    const main = page.getByRole("main");
    await expect(main.getByText("No projects match this search.")).toBeVisible();
    await expect(main.getByText(/No projects yet/)).toHaveCount(0);

    await main.getByRole("button", { name: "Clear search" }).click();
    await expect(main.getByText("Alpha API", { exact: true })).toBeVisible();
    await expect(main.getByText("Beta Web", { exact: true })).toBeVisible();
    expect(new URL(page.url()).searchParams.get("search") ?? "").toBe("");
    await context.close();
  });

  test("on a phone, the Menu tray in the dashboard layout navigates and closes", async ({
    browser,
  }) => {
    const { context, page } = await signedInPage(browser, { width: 390, height: 844 });
    await page.goto("/projects");

    const menu = page.getByRole("button", { name: "Menu" });
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("complementary", { name: "Project context" })).toBeHidden();

    await menu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    const tray = page.getByRole("navigation", { name: "Primary" });
    await expect(tray.getByRole("link")).toHaveText(["Projects", "Runs", "Settings"]);
    await expect(tray.getByRole("link", { name: "Projects" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    // The tray is the panel the Menu button controls; the hidden sidebar also
    // holds the email and a Sign out button.
    const panel = page.locator(`[id="${await menu.getAttribute("aria-controls")}"]`);
    await expect(panel.getByText(email)).toBeVisible();
    await expect(panel.getByRole("button", { name: "Sign out" })).toBeVisible();

    await tray.getByRole("link", { name: "Runs" }).click();
    await page.waitForURL(/\/dashboard$/);
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await context.close();
  });

  test("Sign out in Settings ends the session", async ({ browser }) => {
    const { context, page } = await signedInPage(browser);
    await page.goto("/settings");
    // On mount, SessionProvider fetches the session twice (the second fetch
    // answers its own broadcast), and each response re-issues the session
    // cookie. A click while one is in flight lets it restore the cookie the
    // sign-out cleared. That race comes from next-auth signOut; this
    // test clicks the way a person does, after the page has settled.
    await page.waitForLoadState("networkidle");

    await page.getByRole("main").getByRole("button", { name: "Sign out" }).click();
    await page.waitForURL(/\/auth\/login/);

    await page.goto("/settings");
    expect(new URL(page.url()).pathname).toBe("/auth/login");
    await context.close();
  });
});
