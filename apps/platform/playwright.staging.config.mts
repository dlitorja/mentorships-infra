import { defineConfig, devices } from "@playwright/test";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Playwright configuration for the deployed staging smoke suite.
 *
 * This config is deliberately separate from `playwright.config.mts`:
 *   - it never starts a local `webServer`; it only talks to a deployed host
 *   - it refuses to run without an explicit target
 *   - it uses a single Chromium project and one worker so the smoke run is
 *     deterministic and cheap in the post-deploy workflow
 *
 * Run:
 *   PLAYWRIGHT_TEST_BASE_URL=https://staging.mentorships.huckleberry.art \
 *     pnpm test:staging
 *
 * The target guardrail lives in `tests/staging/helpers/staging-target.ts`
 * and in `scripts/check-staging-target.mjs` (the workflow runs the latter
 * before installing a browser). Production hosts are rejected.
 */
const baseURL = process.env.PLAYWRIGHT_TEST_BASE_URL;

if (!baseURL) {
  throw new Error(
    "PLAYWRIGHT_TEST_BASE_URL is required for the staging smoke suite. " +
      "Point it at the staging host (e.g. https://staging.mentorships.huckleberry.art)."
  );
}

export default defineConfig({
  testDir: path.resolve(__dirname, "../../tests/staging"),
  outputDir: path.resolve(__dirname, "../../test-results/staging"),

  fullyParallel: false,
  forbidOnly: true,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  timeout: 45_000,

  expect: {
    timeout: 10_000,
  },

  reporter: [
    [process.env.CI ? "github" : "list"],
    [
      "html",
      {
        outputFolder: path.resolve(__dirname, "../../playwright-report/staging"),
        open: "never",
      },
    ],
  ],

  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    // Staging is HTTPS with a valid certificate; do not paper over TLS errors.
    ignoreHTTPSErrors: false,
  },

  projects: [
    {
      name: "staging-chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
