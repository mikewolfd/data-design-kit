import { defineConfig } from '@playwright/test';

/** Runs against the built guide: `npm run guide:build`, then `npm run guide:test`. */
export default defineConfig({
  testDir: 'tests',
  fullyParallel: true,
  reporter: 'list',
  outputDir: '../work/style-guide-results',
  use: {
    baseURL: 'http://127.0.0.1:4331',
    launchOptions: process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
  },
  webServer: { command: 'npx astro preview --root style-guide --port 4331 --ignore-lock', cwd: '..', url: 'http://127.0.0.1:4331/home.html', reuseExistingServer: false, timeout: 20_000 },
});
