import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { unstable_dev } from 'wrangler';

const viewer = new URL('../../', import.meta.url);

test('the built Cloudflare Worker serves GET /api/catalogs', async () => {
  execFileSync(process.execPath, ['node_modules/astro/bin/astro.mjs', 'build'], {
    cwd: fileURLToPath(viewer),
    env: { ...process.env, DDK_ASTRO_ADAPTER: 'cloudflare' },
    timeout: 60_000,
  });

  const configUrl = new URL('dist/server/wrangler.json', viewer);
  const config = JSON.parse(readFileSync(configUrl, 'utf8'));
  const worker = await unstable_dev(fileURLToPath(new URL(config.main, configUrl)), {
    config: fileURLToPath(configUrl),
    local: true,
    persist: false,
    logLevel: 'error',
    // The pinned local workerd predates this flag. This route makes no outbound fetches.
    compatibilityFlags: config.compatibility_flags.filter((flag: string) => flag !== 'fetch_redirect_error'),
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true, watch: false },
  });
  try {
    const response = await worker.fetch('/api/catalogs');
    assert.equal(response.status, 200, await response.text());
  } finally {
    await worker.stop();
  }
});
