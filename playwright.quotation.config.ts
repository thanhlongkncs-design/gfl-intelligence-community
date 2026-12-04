import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/** Stubbed-LIVE carrier quotation journeys: real app, loopback carrier stub, never Hapag-Lloyd. */
export default defineConfig({
  ...base,
  globalSetup: undefined,
  testMatch: ["quotationLive.spec.ts"],
  testIgnore: [],
  outputDir: "test-results-quotation",
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 1000 } } },
    { name: "mobile", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
  use: { ...base.use, baseURL: "http://127.0.0.1:3400" },
  webServer: {
    command: "node --import tsx e2e/quotationLiveServer.ts",
    url: "http://127.0.0.1:3400/api/ready",
    timeout: 60000,
    reuseExistingServer: false,
    env: {
      NODE_ENV: "test",
      TEST_DATABASE_URL: process.env.TEST_DATABASE_URL || "",
    },
  },
});
