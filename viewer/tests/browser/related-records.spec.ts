import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Page } from '@playwright/test';
import type { RecordLink } from '../../src/domain/types';

test('a measurement opens its station and matching measurements in the same release', async ({
  page,
}) => {
  await page.goto('/workbench?catalog=watershed&dataset=observations&tab=Data');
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
  await page.goto('/workbench?catalog=watershed&dataset=observations&tab=Data');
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
  await page.goto('/workbench?catalog=watershed&dataset=observations&tab=Data');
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

test('Next match loads the next page with the original key, by keyboard, without losing focus', async ({
  page,
}) => {
  // Pages hold 1, 3 and 1 matches. A reader is never told a partial count as the total.
  const sizes = [1, 3, 1];
  const calls: (string | undefined)[] = [];
  let original: unknown;
  await page.route('**/api/relationships', async (route) => {
    const { row, cursor } = route.request().postDataJSON();
    original ??= row;
    expect(row).toEqual(original);
    const at = cursor ? Number(cursor.slice(5)) : 0;
    calls.push(cursor);
    const before = sizes.slice(0, at).reduce((a, b) => a + b, 0);
    const records = Array.from({ length: sizes[at]! }, (_, i) => ({ code: 'S', label: 'site-' + (before + i + 1) }));
    const more = at + 1 < sizes.length && { cursor: 'page-' + (at + 1) };
    await route.fulfill({ json: { status: 'multiple', records, ...more, ...(cursor && { continued: true }) } });
  });
  await page.goto('/workbench?catalog=watershed&dataset=observations&tab=Data');
  await page.getByRole('button', { name: 'Inspect record 01', exact: true }).click();
  const links = page.locator('details.record-links');
  await links.getByText('Related records', { exact: true }).click();
  await links.getByRole('button', { name: /Forward · station_code → code/ }).click();
  const matches = links.getByRole('group', { name: 'Matching records' });
  const position = matches.locator('[aria-live=polite]');
  await expect(position).toHaveText('Match 1 · more available');
  await expect(matches.getByRole('button', { name: 'Previous match' })).toBeDisabled();
  const next = matches.getByRole('button', { name: 'Next match' });
  // Following a link moves the focus to its title. From there the pager is a few tabs away.
  await expect(links.getByRole('heading', { level: 4 })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(next).toBeFocused();
  for (const text of ['Match 2 · more available', 'Match 3 · more available', 'Match 4 · more available', 'Match 5 of 5']) {
    await page.keyboard.press('Enter');
    await expect(position).toHaveText(text);
    await expect(links).toContainText('site-' + text[6]);
    await expect(next).toBeFocused();
  }
  await expect(next).toBeDisabled();
  await page.keyboard.press('Enter');
  await expect(position).toHaveText('Match 5 of 5');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Space');
  await expect(position).toHaveText('Match 4 of 5');
  expect(calls).toEqual([undefined, 'page-1', 'page-2']);
  const audit = await new AxeBuilder({ page }).include('.record-navigation').analyze();
  expect(audit.violations).toEqual([]);
});

test('a page that cannot be continued says so and keeps the match on screen', async ({ page }) => {
  let ignored = false;
  await page.route('**/api/relationships', (route) =>
    route.request().postDataJSON().cursor && !ignored
      ? route.fulfill({ status: 409, json: { error: { code: 'cursor_mismatch', message: 'stale' } } })
      : route.fulfill({ json: { status: 'multiple', records: [{ code: 'kept' }], cursor: ignored ? 'other' : 'old' } }),
  );
  await page.goto('/workbench?catalog=watershed&dataset=observations&tab=Data');
  await page.getByRole('button', { name: 'Inspect record 01', exact: true }).click();
  const links = page.locator('details.record-links');
  await links.getByText('Related records', { exact: true }).click();
  await links.getByRole('button', { name: /Forward · station_code → code/ }).click();
  await links.getByRole('button', { name: 'Next match' }).click();
  await expect(links.getByText(/no longer valid/)).toBeVisible();
  await expect(links).toContainText('kept');
  await expect(links).toContainText('Match 1 · more available');
  // An older server does not know the cursor. It answers with the first page and a cursor of its own.
  ignored = true;
  await links.getByRole('button', { name: 'Next match' }).click();
  await expect(links.getByText(/next matches are unavailable/)).toBeVisible();
  await expect(links).toContainText('Match 1 · more available');
});

/** Open the first measurement with one link out, `incoming` local links in and one from a peer. */
async function openLinks(page: Page, incoming: number, sameTable = false) {
  await page.route('**/api/relationships?*', async (route) => {
    const response = await route.fetch();
    const answer = await response.json();
    const [out] = answer.links.filter((link: RecordLink) => link.direction === 'forward');
    if (!out) return route.fulfill({ response, json: answer });
    const into = { ...out, direction: 'reverse', targetFields: ['station'] };
    // The server puts links to other catalogs first, whichever way they point.
    const peer = { ...into, targetCatalogId: 'peer', catalogTitle: 'Peer', datasetTitle: 'Visits' };
    const local = Array.from({ length: incoming }, (_, i) => ({
      ...into,
      relationshipId: 'in-' + i,
      datasetTitle: i % 2 ? `precinct_2024__state_${i}` : `County table ${i}`,
    }));
    if (sameTable) {
      const asked = new URL(route.request().url()).searchParams;
      const { datasetId, releaseId } = Object.fromEntries(asked);
      const binding = { ...out.binding, datasetId, releaseId };
      local.push({ ...into, relationshipId: 'same', datasetTitle: 'Same table', binding });
    }
    await route.fulfill({ response, json: { ...answer, links: [peer, out, ...local] } });
  });
  await page.goto('/workbench?catalog=watershed&dataset=observations&tab=Data');
  await page.getByRole('button', { name: 'Inspect record 01', exact: true }).click();
  const links = page.locator('details.record-links');
  await links.getByText('Related records', { exact: true }).click();
  await expect(links.getByRole('button', { name: /Forward · station_code/ })).toBeVisible();
  return links;
}

test('many links to a record stay closed, filter by table and keep the keyboard in place', async ({
  page,
}) => {
  const links = await openLinks(page, 12);
  const summary = links.getByText(
    'Links from other tables to this record (13, 1 from other catalogs)',
  );
  const incoming = links.getByRole('button', { name: /Reverse · / });
  await expect(incoming).toHaveCount(0);

  // The group follows the links out, and opens from the keyboard.
  await links.getByRole('button', { name: /Forward · station_code/ }).focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(summary).toBeVisible();
  await expect(incoming).toHaveCount(13);
  await expect(incoming.first()).toContainText('Peer · Visits');
  await page.keyboard.press('Tab');
  const filter = links.getByRole('searchbox', { name: 'Find a table' });
  await expect(filter).toBeFocused();
  await expect(filter).toHaveAccessibleDescription('13 of 13 links');
  await page.keyboard.type('Precinct 2024 state_1');
  await expect(incoming).toHaveText([/state_1Reverse/, /state_11Reverse/]);
  await expect(filter).toHaveAccessibleDescription('2 of 13 links');
  const audit = await new AxeBuilder({ page }).include('.record-links').analyze();
  expect(audit.violations).toEqual([]);

  // A link that leads nowhere leaves the focus on it, to carry on from there.
  let found = false;
  await page.route('**/api/relationships', (route) =>
    route.fulfill({
      json: found ? { status: 'singular', records: [{ code: 'S' }] } : { status: 'missing' },
    }),
  );
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(links.getByText('No matching record for this key.')).toBeVisible();
  await expect(incoming.first()).toBeFocused();
  found = true;
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(links.getByRole('heading', { level: 4 })).toBeFocused();
  await links.getByRole('button', { name: /Back to/ }).click();
  await expect(summary).toBeVisible();
  await expect(incoming).toHaveCount(0);
});

test('a link back into the same table starts the next record with the group closed', async ({
  page,
}) => {
  const links = await openLinks(page, 12, true);
  await page.route('**/api/relationships', (route) =>
    route.fulfill({
      json: {
        status: 'multiple',
        records: ['one', 'two'].map((label) => ({ station_code: 'S', label })),
      },
    }),
  );
  const group = links.locator('.record-link-group');
  const incoming = links.getByRole('button', { name: /Reverse · / });
  await group.locator('summary').click();
  await group.getByRole('searchbox').fill('same table');
  await incoming.click();
  await expect(links).toContainText('Match 1 of 2');
  await expect(links.getByRole('heading', { level: 4 })).toBeFocused();
  await expect(incoming).toHaveCount(0);
  await group.locator('summary').click();
  await expect(incoming).toHaveCount(14);

  // The next match is another record. The focus stays on the button that showed it.
  const next = links.getByRole('button', { name: 'Next match' });
  await next.click();
  await expect(links).toContainText('Match 2 of 2');
  await expect(next).toBeFocused();
  await expect(incoming).toHaveCount(0);
});

test('up to ten links to a record are listed without a filter', async ({ page }) => {
  const links = await openLinks(page, 9);
  await expect(links.getByRole('button', { name: /Reverse · / })).toHaveCount(10);
  await expect(links.getByRole('searchbox')).toHaveCount(0);
});
