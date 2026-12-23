import { test, expect, type Locator } from "@playwright/test";

// No screenshot: the thumb position is a geometry check. The thumb must sit
// inside its track, 4 px from the right edge when on and 4 px from the left
// edge when off. A thumb without a `left` anchor starts at the button's
// centre (UA `text-align: center`), so the translate pushes it out of the
// track when on and into the "on" half when off.
async function boxes(toggle: Locator) {
  const track = await toggle.boundingBox();
  const thumb = await toggle.locator("span").boundingBox();
  if (!track || !thumb) throw new Error("Toggle is not rendered");
  return { track, thumb };
}

test.beforeEach(async ({ page }) => {
  await page.goto("/visual-harness/toggle");
  // Measure the final position, not a frame of the transition.
  await page.addStyleTag({ content: "* { transition: none !important; }" });
});

test("an on Toggle keeps its thumb inside the track, at the right edge", async ({ page }) => {
  const { track, thumb } = await boxes(page.getByRole("switch", { name: "On" }));
  expect(thumb.x - track.x).toBe(24);
  expect(track.x + track.width - (thumb.x + thumb.width)).toBe(4);
});

test("an off Toggle keeps its thumb inside the track, at the left edge", async ({ page }) => {
  const { track, thumb } = await boxes(page.getByRole("switch", { name: "Off" }));
  expect(thumb.x - track.x).toBe(4);
  expect(track.x + track.width - (thumb.x + thumb.width)).toBe(24);
});
