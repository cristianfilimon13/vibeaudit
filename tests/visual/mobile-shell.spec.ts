import { test, expect } from "@playwright/test";
import { fixture } from "@/../design-system/reference/mobile-shell/fixture";

// MobileNav is md:hidden: at the config's 1440 px default it renders nothing.
test.use({ viewport: { width: 390, height: 844 }, colorScheme: "light" });

test("mobile-shell matches its accepted baseline", async ({ page }) => {
  await page.goto("/visual-harness/mobile-shell");
  // Unconditional: the open tray and the page behind it must be on screen
  // first, so a redirect to /auth/login or a 404 fails here by name instead of
  // as a pixel diff.
  const menu = page.getByRole("button", { name: "Menu" });
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByRole("link", { name: fixture.activeNavLabel, exact: true })
  ).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("button", { name: fixture.signOutLabel, exact: true })).toBeVisible();
  await expect(page.getByText(fixture.user.email, { exact: true })).toBeVisible();
  await expect(page.getByText(fixture.projects[0].name, { exact: true })).toBeVisible();
  // Next's dev indicator (dev server only, never in a production build) sits
  // in the bottom-left corner. It is not part of the shell, so it is hidden,
  // not masked.
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await expect(page).toHaveScreenshot("mobile-shell.png");
});

// No screenshot here: hover is not in the baseline. The tray rows sit on the
// ink surface, so a hovered row must stay dark, like the hovered Sign out
// button, and never turn into a near-white bar in the light theme.
test("mobile-shell keeps the theme toggle dark on hover", async ({ page }) => {
  await page.goto("/visual-harness/mobile-shell");
  const signOut = page.getByRole("button", { name: fixture.signOutLabel, exact: true });
  const toggle = page.getByRole("button", { name: "Dark mode", exact: true });
  await expect(toggle).toBeVisible();
  // The ghost Button animates its colors. Without transitions the hovered
  // value is final as soon as the pointer is on the button.
  await page.addStyleTag({ content: "* { transition: none !important; }" });

  const hoveredBackground = async (target: typeof toggle) => {
    await target.hover();
    return target.evaluate((element) => getComputedStyle(element).backgroundColor);
  };

  const signOutHover = await hoveredBackground(signOut);
  const toggleHover = await hoveredBackground(toggle);

  expect(toggleHover).toBe(signOutHover);
});

// No screenshot here either. The tray is fixed under the 56 px header and is
// about 263 px tall, so on a short viewport (a phone in landscape, or larger
// text) its last rows sit below the screen edge. The tray must scroll inside
// itself, so Sign out can still be reached.
test.describe("on a short viewport", () => {
  test.use({ viewport: { width: 320, height: 256 } });

  test("mobile-shell scrolls the tray to reach Sign out", async ({ page }) => {
    await page.goto("/visual-harness/mobile-shell");
    await expect(page.getByRole("button", { name: "Menu" })).toHaveAttribute(
      "aria-expanded",
      "true"
    );
    const signOut = page.getByRole("button", { name: fixture.signOutLabel, exact: true });
    await signOut.scrollIntoViewIfNeeded();
    await expect(signOut).toBeInViewport({ ratio: 1 });
  });
});
