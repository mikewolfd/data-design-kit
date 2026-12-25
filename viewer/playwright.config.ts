import { defineConfig } from '@playwright/test';
const baseURL = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:4321';
const parsedPort = Number(new URL(baseURL).port || '4321');

export default defineConfig({
  testDir: 'tests/browser',
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  reporter: [['list'], ['json', { outputFile: 'work/browser-results.json' }]],
  ...(process.env.PLAYWRIGHT_AUTO_SERVER === '1'
    ? {
        webServer: {
          command: `HOST=127.0.0.1 PORT=${parsedPort} node dist/server/entry.mjs`,
          // The reviewed picks, so the pages here read them the way the public site reads its list.
          env: { DDK_VIEWER_FEDERATION_PROFILE: '../deploy/spicygov/federation.json' },
          url: baseURL,
          reuseExistingServer: false,
          timeout: 15_000,
        },
      }
    : {}),
  use: {
    baseURL,
    channel: 'chrome',
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
