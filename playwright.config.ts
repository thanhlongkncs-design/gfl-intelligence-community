import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testIgnore: [
    "copilotReadOnly.spec.ts", // Isolated Vite fixture; use test:browser:copilot-readonly.
    "simulation.spec.ts",
    "b2Live.spec.ts",
    "quotationLive.spec.ts",
    "trackingLive.spec.ts",
    // Opt-in 5,000-shipment measurement (GFL_INDEX_SCALE=1); not part of the CI matrix.
    ...(process.env.GFL_INDEX_SCALE ? [] : ["shipmentIndexScale.spec.ts"]),
  ],
  globalSetup: "./e2e/setup.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 60000,
  expect: { timeout: 10000 },
  // Checks annotations remain readable when the Actions log/artifact host is unavailable.
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL: "http://127.0.0.1:3100",
    browserName: "chromium",
    trace: "retain-on-failure",
    launchOptions: {
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
        : {}),
      args: ["--no-sandbox"],
    },
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 1000 } } },
    {
      name: "mobile",
      use: {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
  webServer: {
    command: "npm run db:migrate && (npm run worker & npm run dev)",
    url: "http://127.0.0.1:3100/api/ready",
    reuseExistingServer: false,
    timeout: 60000,
    env: {
      NODE_ENV: "test",
      // One login per journey × desktop + mobile exceeds the production 30/15 min.
      GFL_TEST_LOGIN_RATE_LIMIT: "200",
      PORT: "3100",
      APP_ORIGIN: "http://127.0.0.1:3100",
      GFL_APP_MODE: "operational",
      // Browser journeys drive checks by hand; the background scheduler is covered by integration tests.
      GFL_MONITOR_SCHEDULER: "off",
      GFL_DATA_MODE: "TEST",
      DATABASE_URL: process.env.TEST_DATABASE_URL || "",
      SESSION_SECRET: "browser-test-session-secret-not-for-deployment",
      HAPAG_LLOYD_INTEGRATION_MODE: "MOCK",
      HAPAG_LLOYD_PRICES_MODE: "MOCK",
      HAPAG_LLOYD_SCHEDULES_MODE: "MOCK",
      GEMINI_API_KEY: "",
      OPENAI_API_KEY: "",
      ANTHROPIC_API_KEY: "",
    },
  },
});
