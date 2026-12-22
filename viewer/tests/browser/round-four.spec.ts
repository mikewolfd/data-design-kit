import { expect, test } from '@playwright/test';
import type { CatalogSnapshot } from '../../src/domain/types';
import { buildCrossStackOntology, projectSnapshotForOntology } from '../../src/lib/ontology';

test('Connections pins peer links and Workspace checks changed pins on the same registration', async ({ page, request }) => {
  const source: CatalogSnapshot = await (await request.get('/api/catalogs/watershed')).json();
  const peer = structuredClone(source);
  const [dataset] = source.catalog.datasets;
  const [peerDataset] = peer.catalog.datasets;
  peer.id = 'peer-registration';
  peer.catalog.id = peer.catalogId = 'urn:test:round-four:peer';
  peer.title = 'Pinned peer';
  peer.identity = { ...peer.identity, catalogSha256: 'c'.repeat(64), lockSha256: 'd'.repeat(64) };
  source.catalog.imports = {
    peer: { id: peer.catalog.id, audience: 'public', lockSha256: peer.identity.lockSha256 },
    unavailable: { id: 'urn:test:round-four:missing', audience: 'public', lockSha256: 'e'.repeat(64) },
  };
  const rel = source.catalog.relationships[0]!;
  rel.target = { catalog: 'peer', dataset: peerDataset.alias, paths: [[{ field: 'id' }]] };
  rel.scope = 'version_pair';
  source.catalog.recipes[0]!.inputs.peer_rows = { catalog: 'peer', dataset: peerDataset.alias };
  source.catalog.concepts = [{
    concept: 'urn:test:concept:round-four',
    definition: 'Fixture note',
    fields: [{ dataset: dataset.alias, path: [{ field: 'note' }] },
      { catalog: 'peer', dataset: peerDataset.alias, path: [{ field: 'note' }] },
      { catalog: 'unavailable', dataset: 'discarded', path: [{ field: 'note' }] }],
  }];
  const ontology = buildCrossStackOntology([source, peer].map((snap) => projectSnapshotForOntology(snap)));
  await page.route('**/api/catalogs', (route) => route.fulfill({ json: { catalogs: [source, peer] } }));
  await page.route('**/api/catalogs/watershed', (route) => route.fulfill({ json: source }));
  let peerReads = 0;
  await page.route('**/api/catalogs/peer-registration', (route) => {
    peerReads++;
    return route.fulfill({ json: peer });
  });
  await page.route('**/api/ontology*', (route) => route.fulfill({ json: ontology }));

  await page.goto(`/workbench?catalog=watershed&dataset=${dataset.alias}&tab=Connections&snapshot=${source.identity.catalogSha256}`);
  const peerLinks = page.getByRole('link').and(page.locator('a[href^="/workbench?catalog=peer-registration"]'));
  await expect(peerLinks).toHaveCount(4);
  for (const link of await peerLinks.all()) {
    const href = new URL((await link.getAttribute('href'))!, 'https://viewer.example');
    expect(href.searchParams.get('snapshot')).toBe(peer.identity.catalogSha256);
  }
  await expect(page.getByText('unavailable:discarded')).toBeVisible();
  await expect(page.getByRole('link', { name: /unavailable:discarded/ })).toHaveCount(0);
  await peerLinks.first().click();
  await expect(page).toHaveURL(/catalog=peer-registration/);
  await expect(page.getByRole('heading', { name: peerDataset.title, exact: true })).toBeVisible();

  const before = peerReads;
  await page.evaluate(() => {
    const url = new URL(window.location.href);
    url.searchParams.set('snapshot', 'f'.repeat(64));
    history.pushState({}, '', url);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByText(/This link refers to a different catalog copy/)).toBeVisible();
  await expect(page.getByRole('heading', { name: peerDataset.title, exact: true })).toHaveCount(0);
  expect(peerReads).toBeGreaterThan(before);
});

test('SearchPanel sends the selected native source when the current dataset is unmapped', async ({ page, request }) => {
  const snapshot: CatalogSnapshot = await (await request.get('/api/catalogs/watershed')).json();
  snapshot.capabilities.search = true;
  snapshot.searchSourceMap = {
    archive_: { dataset: ' observations ' },
    sibling: { dataset: 'observations' },
  };
  await page.route('**/api/catalogs/watershed', (route) => route.fulfill({ json: snapshot }));
  await page.route('**/api/search?*', (route) => route.fulfill({ json: { recencySources: ['archive_'] } }));
  await page.route('**/api/search', (route) => route.fulfill({ json: { status: 'succeeded', results: [], hasMore: false } }));
  await page.route('**/api/facets', (route) => route.fulfill({ json: { status: 'succeeded', facets: {} } }));
  await page.goto(`/workbench?catalog=watershed&dataset=stations&tab=Search&snapshot=${snapshot.identity.catalogSha256}`);
  const scope = page.getByRole('combobox', { name: 'Scope', exact: true });
  await expect(scope).toHaveValue('archive_');
  await expect(scope.getByRole('option')).toHaveCount(2);
  await expect(scope.getByRole('option', { name: /All indexed datasets/ })).toHaveCount(0);
  const order = page.getByRole('combobox', { name: 'Sort order' });
  await expect(order.getByRole('option', { name: 'Newest first' })).toHaveCount(1);
  await order.selectOption('recency');
  await scope.selectOption('sibling');
  await expect(order.getByRole('option', { name: 'Newest first' })).toHaveCount(0);
  await expect(order).toHaveValue('relevance');
  const search = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/search');
  await page.getByRole('button', { name: 'Search records' }).click();
  const sent = (await search).postDataJSON();
  expect(sent.filters).toEqual({ source_id: ['sibling'] });
  expect(sent.sort).toBe('relevance');
});

test('DataPanel hides composite presets and returns the filtered readings in descending order', async ({ page, request }) => {
  const snapshot: CatalogSnapshot = await (await request.get('/api/catalogs/watershed')).json();
  snapshot.capabilities.structuredRead = true;
  const columns = ['station_code', 'concentration'];
  const filters = [{ column: 'station_code', op: 'eq', value: 'ALDER' }];
  const sort = [{ column: 'concentration', direction: 'desc' }];
  snapshot.catalog.extensions!['urn:ddk:read-presets'] = [
    { id: 'scalar', dataset: 'observations', title: 'Alder readings', columns, filters, sort, limit: 5 },
    { id: 'composite-sort', dataset: 'observations', title: 'Sort by array', sort: [{ column: 'readings', direction: 'asc' }] },
    { id: 'composite-filter', dataset: 'observations', title: 'Filter by array', filters: [{ column: 'readings', op: 'eq', value: [] }] },
  ];
  await page.route('**/api/catalogs/watershed', (route) => route.fulfill({ json: snapshot }));
  await page.goto(`/workbench?catalog=watershed&dataset=observations&tab=Data&snapshot=${snapshot.identity.catalogSha256}`);
  const presets = page.getByRole('group', { name: 'Starter read presets' });
  await expect(presets.getByRole('button', { name: 'Alder readings' })).toBeVisible();
  await expect(presets.getByRole('button', { name: /by array/ })).toHaveCount(0);
  const outgoing = page.waitForRequest((req) =>
    new URL(req.url()).pathname === '/api/read' && req.postDataJSON()?.filters?.[0]?.column === 'station_code');
  const returned = page.waitForResponse((res) =>
    new URL(res.url()).pathname === '/api/read' && res.request().postDataJSON()?.filters?.[0]?.column === 'station_code');
  await presets.getByRole('button', { name: 'Alder readings' }).click();
  const sent = (await outgoing).postDataJSON();
  expect(sent).toMatchObject({ catalogId: 'watershed', columns, filters, sort, limit: 5 });
  const response = await returned;
  expect(response.ok()).toBe(true);
  const { rows } = await response.json();
  expect(rows).toEqual(['2.100000000000000001', '1.900000000000000001', '1.700000000000000001',
    '1.500000000000000001', '1.300000000000000001']
    .map(($number) => ({ station_code: 'ALDER', concentration: { $number } })));
});
