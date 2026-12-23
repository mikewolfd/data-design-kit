import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { cellsOf } from './csv';

const catalogId = 'congress-authored';
const nativeRelease = '0ed378bde1c3dfbf218d1b3be9b067551dbc522f3b00bc854fe8b9f9a664b311';
const rules = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/* These checks use the retained Congress files through the real local reader. No answer is intercepted. */
async function congress(request: APIRequestContext) {
  const response = await request.get(`/api/catalogs/${catalogId}`);
  test.skip(response.status() === 404, `${catalogId} is not enabled`);
  expect(response.ok()).toBe(true);
  const snapshot = await response.json();
  expect(snapshot.audience).toBe('local');
  expect(snapshot.exampleData).toBe('authored');
  expect(snapshot.catalog.datasets).toHaveLength(23);
  expect(snapshot.catalog.versions).toHaveLength(17);
  expect(snapshot.catalog.releases).toEqual([]);
  expect(snapshot.catalog.selections).toEqual([]);
  expect(snapshot.capabilities).toMatchObject({ query: false });
  return snapshot;
}

/** Opens a dataset with no version in the address, and returns what the reader answered. */
async function openTable(page: Page, dataset: string) {
  const reading = page.waitForResponse(
    (response) => response.url().endsWith('/api/read') && response.request().method() === 'POST',
  );
  await page.goto(`/table?${new URLSearchParams({ catalog: catalogId, dataset })}`);
  const response = await reading;
  expect(response.ok()).toBe(true);
  return response.json();
}

test('the only version opens by itself, with its seven rows and where they came from', async ({
  page,
  request,
}) => {
  const { catalog } = await congress(request);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const dataset = catalog.datasets.find((row: any) => row.alias === 'list');
  const [version, ...others] = catalog.versions.filter((row: any) => row.dataset === 'list');
  expect(others).toEqual([]);
  const file = catalog.representations.find((row: any) => row.version === version.id);

  const read = await openTable(page, 'list');
  expect(read.status).toBe('ok');
  expect(read.binding).toMatchObject({
    datasetId: dataset.id,
    versionId: version.id,
    representationId: file.id,
  });
  expect(read.binding.releaseId).toBeUndefined();
  expect(read.release).toBeUndefined();
  expect(read.rows).toHaveLength(7);
  expect(read.rowPositions).toEqual([0, 1, 2, 3, 4, 5, 6]);
  expect(read.readEvidence.kind).toBe('owner');
  expect(read.readEvidence.consumed).toEqual(read.binding);
  const { details } = read.readEvidence;
  expect(details.releaseId).toBe(nativeRelease);
  expect(details.file).toMatchObject({
    name: 'list.parquet',
    sha256: version.reference.value.sha256,
  });
  expect(details.schema.length).toBeGreaterThan(0);
  expect(details.rowPositions).toHaveLength(7);
  expect(details.ownerModule.configuration.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(details.ownerModule.entry).toBeTruthy();

  await expect(page.locator('tbody tr')).toHaveCount(7);
  await expect(page.getByText('7 rows, which is the whole table')).toBeVisible();
  expect(errors).toEqual([]);
});

test('nested values keep every occurrence on the screen and in the download', async ({
  page,
  request,
}) => {
  await congress(request);
  const read = await openTable(page, 'detail');
  expect(read.rows).toHaveLength(7);
  const lists = read.rows.flatMap((row: any) => Object.values(row)).filter(Array.isArray);
  expect(lists.length).toBeGreaterThan(0);
  await expect(page.locator('tbody tr')).toHaveCount(7);
  await page.locator('tbody tr').first().getByRole('button').first().click();
  await expect(page.locator('dl.values')).toBeVisible();

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download these 7 rows (CSV)' }).click();
  const [head, ...lines] = await cellsOf(await download);
  expect(lines).toHaveLength(7);
  /* A list keeps every item, in order. Numbers are compared as the text the reader sent. */
  const exact = (value: any): any =>
    Array.isArray(value)
      ? value.map(exact)
      : value && typeof value === 'object'
        ? '$number' in value
          ? Number(value.$number)
          : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, exact(item)]))
        : value;
  read.rows.forEach((row: any, at: number) => {
    for (const [name, value] of Object.entries(row))
      if (Array.isArray(value))
        expect(JSON.parse(lines[at]![head!.indexOf(name)]!)).toEqual(exact(value));
  });
});

for (const [name, viewport] of [
  ['desktop', { width: 1440, height: 1000 }],
  ['mobile', { width: 390, height: 844 }],
] as const)
  test(`sources open on ${name} without reading a row or the record of a check`, async ({
    page,
    request,
  }) => {
    const { catalog } = await congress(request);
    const run = catalog.runs[0];
    const version = catalog.versions.find((row: any) => run.outputs.includes(row.id));
    const operations: string[] = [];
    page.on('request', (sent) => {
      if (/\/api\/(read|query|evidence)(?:\?|$)/.test(sent.url())) operations.push(sent.url());
    });
    await page.setViewportSize(viewport);
    const place = { catalog: catalogId, dataset: version.dataset, version: version.id };
    await page.goto(`/sources?${new URLSearchParams(place)}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    const { violations } = await new AxeBuilder({ page }).withTags(rules).analyze();
    expect(violations).toEqual([]);
    expect(operations).toEqual([]);
  });
