import { defineConfig, devices } from "@playwright/test";

// Browser tests against the staging site, with throwaway accounts made by the provisioning script (STAGING_CREDS = path to its JSON).
// Run:  STAGING_URL=https://staging.sheplates.com STAGING_CREDS=/path/creds.json npx playwright test -c playwright.staging.config.ts
export default defineConfig({
  testDir: "./tests/staging-ui",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  timeout: 90_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: process.env.STAGING_URL || "https://staging.sheplates.com",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    channel: "chrome",
    ...devices["Desktop Chrome"],
    viewport: { width: 1360, height: 900 },
  },
});
