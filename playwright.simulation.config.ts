import { defineConfig } from "@playwright/test";
import base from "./playwright.config";
export default defineConfig({
  ...base,
  globalSetup: undefined,
  testMatch: "simulation.spec.ts",
  testIgnore: [],
  outputDir: "test-results-simulation",
  use: { ...base.use, baseURL: "http://127.0.0.1:3200" },
  webServer: {
    command: "node --import tsx e2e/simulationServer.ts",
    url: "http://127.0.0.1:3200/api/ready",
    timeout: 60000,
    reuseExistingServer: false,
    env: {
      NODE_ENV: "test",
      TEST_DATABASE_URL: process.env.TEST_DATABASE_URL || "",
    },
  },
});
