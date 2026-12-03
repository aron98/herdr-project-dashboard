/**
 * Playwright for the web board (plan §4): every page in desktop and phone
 * viewports, in Chromium, Firefox and WebKit (spec N8). Runs on Node:
 * `bun run test:web`. The specs are `*.e2e.ts`, so `bun test` leaves them out.
 */
import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.WEB_E2E_PORT ?? "7399");

/** N8: phones from 360 px wide. */
const PHONE_VIEWPORT = { width: 360, height: 780 };

export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.e2e.ts",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
  },
  webServer: {
    command: `bun e2e/serve.ts ${PORT}`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    stdout: "pipe",
    timeout: 60_000,
  },
  projects: [
    { name: "chromium-desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox-desktop", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit-desktop", use: { ...devices["Desktop Safari"] } },
    {
      name: "chromium-phone",
      use: { ...devices["Pixel 7"], viewport: PHONE_VIEWPORT },
    },
    {
      // Firefox has no mobile emulation (`isMobile`); a narrow touch viewport stands in.
      name: "firefox-phone",
      use: { ...devices["Desktop Firefox"], viewport: PHONE_VIEWPORT, hasTouch: true },
    },
    {
      name: "webkit-phone",
      use: { ...devices["iPhone 15"], viewport: PHONE_VIEWPORT },
    },
  ],
});
