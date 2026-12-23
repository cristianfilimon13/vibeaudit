import { defineConfig, devices } from "@playwright/test";

const storageState = "./tests/e2e/fixtures/storageState.json";

const publicOnlySpecs = ["**/first-account-bootstrap.spec.ts"];

const authenticatedOnlySpecs = [
  "**/add-project-flow.spec.ts",
  "**/audit-sdk-smoke.spec.ts",
  "**/dashboard.spec.ts",
  "**/domain-compare.spec.ts",
  "**/partial-audit.spec.ts",
  "**/slug-routing.spec.ts",
  "**/redesign/bulk-finding-verification.spec.ts",
  "**/redesign/compare-flow.spec.ts",
  "**/redesign/finding-recheck.spec.ts",
  "**/redesign/shell-document-scroll.spec.ts",
  "**/redesign/static-analyzer-ui.spec.ts",
];

export default defineConfig({
  testDir: "./tests/e2e",
  globalSetup: "./tests/e2e/fixtures/auth.setup.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: "html",
  use: {
    baseURL: "http://localhost:3135",
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "storageState",
      testIgnore: publicOnlySpecs,
      use: { ...devices["Desktop Chrome"], storageState },
    },
    {
      name: "no-auth",
      testIgnore: authenticatedOnlySpecs,
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    command: "npm run dev",
    url: "http://localhost:3135",
    reuseExistingServer: !process.env.CI,
  },
});
