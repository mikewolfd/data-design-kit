import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseExactData } from '../../src/domain/exact';
import { DEFAULT_DOCSPEC_SHA256 } from '../../src/server/commerce-native';
import { cellsOf } from './csv';

const versionId =
  'urn:ddk:file-version:667e1cdb71e36ebef8639a894100bcc50d3ab83bc4c02f18ab2e3f9a6f71eb24';
const resultSha = 'ff0efd8f35eb3b64e23a2f195cbfd2c9989173020b4681ae783bc0f2301ba4c6';
const sqlSha = 'ca01fbd8506181c0f7a4766c61712613a32f8882007b2a941247b13703183670';
const place = `catalog=commerce-native&dataset=daily-revenue&version=${encodeURIComponent(versionId)}`;
const byGrain = (rows: any[]) =>
  [...rows].sort((a, b) =>
    `${a.order_day}\0${a.region}`.localeCompare(`${b.order_day}\0${b.region}`),
  );
async function enabled(request: any) {
  const list = await (await request.get('/api/catalogs')).json();
  test.skip(
    !list.catalogs.some((c: any) => c.id === 'commerce-native'),
    'The local qualified owner flow is not enabled',
  );
  const response = await request.get('/api/catalogs/commerce-native');
  expect(response.ok()).toBe(true);
  return response.json();
}

const runNative = process.env.DDK_VIEWER_RUN_NATIVE_ACCEPTANCE === '1';
const replayPath = runNative ? undefined : process.env.DDK_VIEWER_REPLAY_COMMERCE;
const noJourney =
  'The retained Commerce journey is evidence kept outside the repository; set DDK_VIEWER_REPLAY_COMMERCE to it (see README, Evidence archive).';
test(`${runNative ? 'real DocSpec execution' : 'retained DocSpec responses'}: rows, a publisher question, exact numbers and check evidence form one journey`, async ({
  page,
  request,
}) => {
  test.skip(!runNative && !replayPath, noJourney);
  const snapshot = await enabled(request);
  if (replayPath) {
    const retained = JSON.parse(await readFile(replayPath, 'utf8'));
    expect(retained.catalog.catalogSha256).toBe(snapshot.identity.catalogSha256);
    const nativeReceipt = retained.nativeReadReceipt;
    expect(nativeReceipt.record).toEqual(retained.read.readEvidence.record);
    const receiptBytes = await readFile(fileURLToPath(nativeReceipt.record.uri));
    expect(createHash('sha256').update(receiptBytes).digest('hex')).toBe(
      nativeReceipt.record.sha256,
    );
    expect(parseExactData(receiptBytes.toString('utf8'))).toEqual(nativeReceipt.document);
    // Replay the verified historical receipt without granting the preview access to its archive.
    await page.route('**/api/evidence', async (route) => {
      const body = route.request().postDataJSON();
      if (body.record.uri !== nativeReceipt.record.uri) return route.continue();
      expect(body.record).toEqual(nativeReceipt.record);
      await route.fulfill({ json: nativeReceipt });
    });
    await page.route('**/api/read', async (route) => {
      const body = route.request().postDataJSON();
      expect(body.datasetId).toBe(retained.read.binding.datasetId);
      expect(body.versionId).toBe(retained.read.binding.versionId);
      expect(body.representationId).toBe(retained.read.binding.representationId);
      expect(body.releaseId).toBe(retained.read.binding.releaseId);
      await route.fulfill({ json: retained.read });
    });
    await page.route('**/api/query', async (route) => {
      const body = route.request().postDataJSON();
      expect(body.recipeId).toBe(retained.query.execution.recipeId);
      expect(body.bindings.daily_revenue.versionId).toBe(
        retained.query.bindings.daily_revenue.versionId,
      );
      await route.fulfill({ json: retained.query });
    });
  }
  expect(snapshot.audience).toBe('local');
  expect(snapshot.capabilities.readDatasetIds).toEqual([
    'urn:example:commerce:dataset:daily-revenue',
  ]);
  expect(snapshot.capabilities.queryRecipeIds).toEqual([
    'urn:example:commerce:recipe:checked-revenue',
  ]);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const reading = page.waitForResponse((r) => r.url().endsWith('/api/read'));
  await page.goto(`/table?${place}`);
  const read = await (await reading).json();
  expect(read.status).toBe('ok');
  expect(read.binding.versionId).toBe(versionId);
  expect(read.readEvidence.kind).toBe('owner');
  expect(read.readEvidence.consumed).toEqual(read.binding);
  expect(read.continuation).toBe('complete');
  expect(byGrain(read.rows).map((row: any) => row.amount_cents.$number)).toEqual([
    '1700',
    '500',
    '250',
  ]);
  if (runNative) {
    // Direct Parquet reads supply response-bound details, not a job execution receipt.
    expect(read.readEvidence.record).toBeUndefined();
    expect(read.readEvidence.details.shards).toHaveLength(1);
    expect(read.readEvidence.details.shards[0].sha256).toBe(resultSha);
  }
  await expect(page.locator('tbody tr')).toHaveCount(3);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download these 3 rows (CSV)' }).click();
  const [head, ...lines] = await cellsOf(await download);
  expect(lines.map((line) => line[head!.indexOf('amount_cents')])).toEqual(
    read.rows.map((row: any) => row.amount_cents.$number),
  );

  const querying = page.waitForResponse((r) => r.url().endsWith('/api/query'));
  await page.goto(
    `/ask?${place}&q=${encodeURIComponent('urn:example:commerce:recipe:checked-revenue')}`,
  );
  const query = await (await querying).json();
  expect(query.status).toBe('ok');
  expect(query.bindings.daily_revenue.versionId).toBe(versionId);
  expect(query.execution.kind).toBe('owner');
  expect(query.execution.sqlSha256).toBe(sqlSha);
  if (runNative) {
    expect(query.execution.engine).toMatchObject({
      id: 'docspec',
      binarySha256: DEFAULT_DOCSPEC_SHA256,
    });
    expect(query.execution.consumedBindings).toEqual(query.bindings);
  }
  expect(byGrain(query.rows)).toEqual(byGrain(read.rows));

  await page.goto(`/sources?${place}`);
  await expect(page.locator('#checks')).toBeVisible();
  const version = snapshot.catalog.versions.find((row: any) => row.id === versionId);
  expect(version.reference.value.sha256).toBe(resultSha);
  expect(errors).toEqual([]);
});

test('commerce screens fit and stay accessible, and a dataset with no reader says so', async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const snapshot = await enabled(request);
  // Layout only: no reader is needed, so a failed read is an accepted state here.
  await page.route('**/api/{read,query}', (route) => route.abort('blockedbyclient'));
  const customers = snapshot.catalog.versions.find((v: any) => v.dataset === 'customers').id;
  await page.goto(
    `/table?catalog=commerce-native&dataset=customers&version=${encodeURIComponent(customers)}`,
  );
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^Choose from \d+ columns$/);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const screen of ['dataset', 'table', 'connections', 'ask', 'sources']) {
      await page.goto(`/${screen}?${place}`);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `${width}px ${screen} must fit the screen`,
      ).toBe(true);
      const { violations } = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      expect(violations, `${width}px ${screen}`).toEqual([]);
    }
  }
});
