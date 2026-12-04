import { defineConfig } from '@playwright/test';
// Isolated sidebar verification: no migrations, seeds, resets, database or providers.
export default defineConfig({
  testDir: './e2e', testMatch: 'copilotReadOnly.spec.ts', workers: 1,
  use: { baseURL: 'http://127.0.0.1:3123', launchOptions: { ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}), args: ['--no-sandbox'] } },
  projects: [{ name: 'desktop', use: { viewport: { width: 1440, height: 1000 } } }, { name: 'mobile', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } }],
  webServer: { command: 'npx vite e2e/fixtures --config vite.config.ts --host 127.0.0.1 --port 3123 --strictPort', url: 'http://127.0.0.1:3123/copilotReadOnly.html', reuseExistingServer: false },
});
