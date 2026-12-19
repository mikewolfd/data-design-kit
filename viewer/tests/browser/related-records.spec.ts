import { test, expect } from '@playwright/test';

test('a measurement opens its station and matching measurements in the same release', async ({
  page,
}) => {
  await page.goto('/?catalog=watershed&dataset=observations&tab=Data');
  await page.getByRole('button', { name: 'Inspect record 01', exact: true }).click();
  const inspector = page.getByRole('region', { name: 'Record detail', exact: true });
  await inspector.getByText('Related records', { exact: true }).click();
  const links = inspector.locator('details.record-links');
  await links.getByRole('button', { name: /Forward · station_code → code/ }).click();
  await expect(links.getByRole('heading', { name: /station/i })).toBeVisible();
  await links.getByRole('button', { name: /Reverse · code → station_code/ }).click();
  await expect(links.getByRole('heading', { name: /observations/i })).toBeVisible();
  await links.getByRole('button', { name: /Back to .*station/i }).click();
  await expect(links.getByRole('heading', { name: /station/i })).toBeVisible();
  await inspector.getByRole('button', { name: 'Next record', exact: true }).click();
  await expect(inspector.locator('details.record-links[open]')).toHaveCount(0);
});

test('path finder loads on demand and verifies the return trip instead of replaying history', async ({
  page,
}) => {
  // Extend the synthetic watershed fixture with one synthetic operator lookup.
  // Keep the real graph endpoint, first hop, last hop and DuckDB worker.
  const calls: string[] = [];
  let engineRequests = 0;
  page.on('request', (req) => {
    if (req.url().includes('/duckdb/')) engineRequests++;
  });
  await page.route('**/api/record-graph', async (route) => {
    const response = await route.fetch();
    const graph: import('../../src/domain/record-graph').RecordGraph = await response.json();
    const station = graph.nodes.findIndex(
      (n) => n.catalogId === 'watershed' && n.binding.datasetId.endsWith(':stations'),
    );
    expect(station).toBeGreaterThanOrEqual(0);
    const operator =
      graph.nodes.push({
        ...graph.nodes[station],
        catalogId: 'synthetic-network',
        catalogTitle: 'Synthetic network',
        datasetTitle: 'Operators',
      }) - 1;
    graph.edges.push({
      id: 'operator',
      source: { node: station, fields: ['code'] },
      target: { node: operator, fields: ['station'] },
      nulls: 'skip',
    });
    await route.fulfill({ response, json: graph });
  });
  await page.route('**/api/relationships', async (route) => {
    const { relationshipId, direction, row } = route.request().postDataJSON();
    calls.push(direction);
    if (relationshipId !== 'operator') return route.continue();
    const record = direction === 'forward' ? { station: row.code } : { code: row.station };
    await route.fulfill({ json: { status: 'singular', records: [record] } });
  });
  await page.goto('/?catalog=watershed&dataset=observations&tab=Data');
  await page.getByRole('button', { name: 'Inspect record 01', exact: true }).click();
  const box = page.locator('details.record-links');
  await box.getByText('Related records', { exact: true }).click();
  await expect(box.getByRole('button', { name: /Forward · station_code/ })).toBeVisible();
  expect(engineRequests).toBe(0);
  await box.getByRole('button', { name: 'Find a path' }).click();
  const panel = box.getByRole('region', { name: 'Record paths' });
  await panel.getByLabel('Destination catalog').selectOption({ label: 'Synthetic network' });
  await box.getByRole('button', { name: 'Close path finder' }).click();
  await expect(panel).toHaveCount(0);
  await box.getByRole('button', { name: 'Find a path' }).click();
  await panel.getByLabel('Destination catalog').selectOption({ label: 'Synthetic network' });
  expect(engineRequests).toBe(1);
  expect(calls).toEqual([]);
  await panel.getByRole('button', { name: 'Follow path' }).click();
  await expect(panel.getByRole('listitem').nth(1)).toContainText('station =');
  await panel.getByRole('button', { name: 'Reverse path' }).click();
  await expect(panel.getByRole('listitem').nth(1)).toContainText('station_code =');
  expect(calls).toEqual(['forward', 'forward', 'reverse', 'reverse']);
  await panel.getByRole('button', { name: 'Open record' }).click();
  await expect(box.getByRole('heading', { name: /observations/i })).toBeVisible();
  await expect(box.getByRole('button', { name: /Back to .*station/i })).toBeVisible();
  await expect(panel).toHaveCount(0);
});

test('next and previous match cross an index page with the original key', async ({ page }) => {
  const offsets: number[] = [];
  let original: unknown;
  await page.route('**/api/relationships', async (route) => {
    const { row, indexPage } = route.request().postDataJSON();
    if (!offsets.length) original = row;
    else {
      expect(row).toEqual(original);
      expect(indexPage.token).toBe('verified');
    }
    const offset = indexPage?.offset ?? 0;
    offsets.push(offset);
    const records = Array.from({ length: Math.min(10, 11 - offset) }, (_, i) => ({
      code: row.station_code,
      label: 'site-' + (offset + i),
    }));
    await route.fulfill({
      json: {
        status: 'multiple',
        records,
        indexPage: { token: 'verified', total: 11, offset, positions: [] },
      },
    });
  });
  await page.goto('/?catalog=watershed&dataset=observations&tab=Data');
  await page.getByRole('button', { name: 'Inspect record 01', exact: true }).click();
  const links = page.locator('details.record-links');
  await links.getByText('Related records', { exact: true }).click();
  await links.getByRole('button', { name: /Forward · station_code/ }).click();
  const next = links.getByRole('button', { name: 'Next match' });
  for (let i = 0; i < 10; i++) await next.click();
  await expect(links).toContainText('11 of 11');
  await expect(links).toContainText('site-10');
  await expect(next).toBeDisabled();
  await links.getByRole('button', { name: 'Previous match' }).click();
  await expect(links).toContainText('10 of 11');
  await expect(links).toContainText('site-9');
  expect(offsets).toEqual([0, 10, 0]);
});

test('a page cut to one large match says that more are available', async ({ page }) => {
  await page.route('**/api/relationships', (route) =>
    route.fulfill({ json: { status: 'multiple', records: [{ code: 'large' }], cursor: 'next' } }),
  );
  await page.goto('/?catalog=watershed&dataset=observations&tab=Data');
  await page.getByRole('button', { name: 'Inspect record 01', exact: true }).click();
  const links = page.locator('details.record-links');
  await links.getByText('Related records', { exact: true }).click();
  await links.getByRole('button', { name: /Forward · station_code → code/ }).click();
  await expect(links.getByText('1 of 1 shown · more available')).toBeVisible();
});
