import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/** B2 stubbed-LIVE journey: real app in LIVE data mode against a loopback carrier stub. */
export default defineConfig({
  ...base,
  globalSetup: undefined,
  testMatch: ["b2Live.spec.ts", "trackingLive.spec.ts"],
  testIgnore: [],
  outputDir: "test-results-live",
  projects: [{ name: "desktop", use: { viewport: { width: 1440, height: 1000 } } }],
  use: { ...base.use, baseURL: "http://127.0.0.1:3300" },
  webServer: {
    command: "node --import tsx e2e/liveStubServer.ts",
    url: "http://127.0.0.1:3300/api/ready",
    timeout: 60000,
    reuseExistingServer: false,
    env: {
      NODE_ENV: "test",
      TEST_DATABASE_URL: process.env.TEST_DATABASE_URL || "",
    },
  },
});
