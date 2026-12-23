import { defineConfig, devices } from "@playwright/test";

// Hermetic visual regression gate. It checks a component on a frozen fixture.
// Deliberately separate from playwright.config.ts: no shared setup/teardown
// hooks, no dependency on a seeded database, and never picked up by CI
// unless invoked with -c explicitly.
export default defineConfig({
  testDir: "./tests/visual",
  // Playwright empties its outputDir at the start of every run. The default
  // (`test-results/`) is the e2e suite's too, so the gate gets its own folder.
  outputDir: "./test-results/visual",
  // {projectName} and {platform} are kept deliberately. This gate is
  // darwin-only by decision: the baselines come from one platform, and a human
  // updates them.
  // The suffix is what makes a run on any other OS fail as "snapshot missing"
  // instead of as a pixel diff that reads like a real regression.
  snapshotPathTemplate: "tests/visual/__screenshots__/{arg}-{projectName}-{platform}{ext}",
  expect: {
    toHaveScreenshot: {
      // Reinforces Playwright's own animations:"disabled" / caret:"hide"
      // defaults for every toHaveScreenshot call.
      stylePath: "./tests/visual/freeze.css",
    },
  },
  use: {
    // Specs navigate by path (`page.goto("/visual-harness/<slug>")`).
    baseURL: "http://localhost:3135",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 900 },
      },
    },
  ],
  webServer: {
    command: "npm run dev",
    // port, not url: a url check counts the server as up only when / answers
    // below 404, so a project whose / is a 404 (no root page) or a 500 (its
    // database is down) reads as "no server", and Playwright starts a second
    // dev server on the taken port. The port check only asks whether
    // something listens there.
    port: 3135,
    reuseExistingServer: true,
  },
});
