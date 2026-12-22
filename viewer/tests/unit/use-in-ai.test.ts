import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { UseInAI } from '../../src/components/Workspace';
import { GET as catalogByIdGet } from '../../src/pages/api/catalogs/[id]';
import { setTestPlatformContainer } from '../../src/server/container';

const VIEWER_ROOT = resolve(import.meta.dirname, '../..');
const ASSEMBLY_EXT = 'urn:ddk:catalog:assembly';
const LOOKUP_EXT = 'urn:ddk:catalog:lookup-keys';

function sampleSnapshot() {
  const fixture = (name: string) =>
    JSON.parse(readFileSync(resolve(VIEWER_ROOT, 'fixtures/watershed', name), 'utf8'));
  const catalog = fixture('catalog.ddk.json');
  const report = fixture('catalog.report.json');
  const lock = fixture('catalog.lock.json');
  catalog.extensions[LOOKUP_EXT] = [{ dataset: 'stations', fields: ['code'] }];
  report.metadata = { definitionUses: { large: 'x'.repeat(4096) } };
  return {
    id: 'watershed',
    title: 'Watershed observatory',
    description: 'Watershed fixture catalog',
    mode: 'fixture' as const,
    audience: 'public' as const,
    catalog,
    report,
    lock,
    identity: { catalogSha256: 'a'.repeat(64), reportSha256: 'b'.repeat(64), lockSha256: 'c'.repeat(64) },
    capabilities: { read: true, structuredRead: true, query: false, search: false, rowAction: true },
    definitions: {},
    federation: {
      digest: 'd'.repeat(64),
      pin: { id: 'watershed', audience: 'public' as const, lockSha256: 'c'.repeat(64), registration: 'watershed' },
      links: [{ id: 'fed-link-1', source: { dataset: 'observations', paths: [[{ field: 'station_code' }]], pin: { id: 'watershed', audience: 'public' as const, lockSha256: 'c'.repeat(64), registration: 'watershed' } }, target: { dataset: 'stations', paths: [[{ field: 'code' }]], pin: { id: 'watershed', audience: 'public' as const, lockSha256: 'c'.repeat(64), registration: 'watershed' } } }],
    },
  };
}

async function fetchCatalog(query = '', headers: Record<string, string> = {}) {
  const snap = sampleSnapshot();
  setTestPlatformContainer({
    catalogService: {
      snapshot: async () => snap,
    },
  } as any);
  try {
    const url = new URL(`https://viewer.example/api/catalogs/watershed${query}`);
    const request = new Request(url.href, { headers });
    const res = await catalogByIdGet({ params: { id: 'watershed' }, url, request, locals: {} } as any);
    assert.equal(res.status, 200);
    return { body: await res.json(), snap };
  } finally {
    setTestPlatformContainer(undefined);
  }
}

test('GET /api/catalogs/[id]?mode=ai and ?compact=1 return slim AI catalog JSON while preserving core metadata', async () => {
  const { body: full, snap } = await fetchCatalog();
  const fullBytes = Buffer.byteLength(JSON.stringify(full));

  for (const query of ['?mode=ai', '?compact=1']) {
    const { body } = await fetchCatalog(query);
    const slimBytes = Buffer.byteLength(JSON.stringify(body));
    assert.ok(slimBytes < fullBytes, `${query} (${slimBytes}) should be smaller than full (${fullBytes})`);
    assert.equal(body.mode, snap.mode);
    assert.equal(body.responseMode, 'ai');
    assert.equal(body.fullCatalogUrl, '/api/catalogs/watershed');
    assert.equal(body.lock, undefined);
    assert.equal(body.catalog.extensions[ASSEMBLY_EXT], undefined);
    assert.deepEqual(body.catalog.extensions[LOOKUP_EXT], snap.catalog.extensions[LOOKUP_EXT]);
    assert.deepEqual(body.catalog.datasets, snap.catalog.datasets);
    assert.deepEqual(body.catalog.concepts, snap.catalog.concepts);
    assert.deepEqual(body.catalog.relationships, snap.catalog.relationships);
    assert.deepEqual(body.federation, snap.federation);
    assert.deepEqual(body.identity, snap.identity);
    assert.equal(body.title, snap.title);
    assert.equal(body.description, snap.description);
    assert.deepEqual(body.report.checks, []);
    assert.equal(body.report.checksDeferred, true);
    assert.equal(body.report.checkCount, snap.report.checks.length);
    assert.equal(body.report.decision, snap.report.decision);
    assert.equal(body.report.metadata, undefined);
    assert.deepEqual(body.omitted, [
      `catalog.extensions.${ASSEMBLY_EXT}`,
      'lock',
      'report.checks',
      'report.metadata',
    ]);
  }
});

test('X-DDK-Compact: 1 keeps assembly and lock for the Workspace UI while deferring checks', async () => {
  const { body, snap } = await fetchCatalog('', { 'X-DDK-Compact': '1' });
  assert.equal(body.mode, snap.mode);
  assert.equal(body.responseMode, undefined);
  assert.deepEqual(body.catalog.extensions[ASSEMBLY_EXT], snap.catalog.extensions[ASSEMBLY_EXT]);
  assert.deepEqual(body.lock, snap.lock);
  assert.deepEqual(body.report.checks, []);
  assert.equal(body.report.checksDeferred, true);
  assert.equal(body.report.checkCount, snap.report.checks.length);
});

test('?mode=ai&include=... selectively restores omitted sections', async () => {
  const { body: withSome, snap } = await fetchCatalog('?mode=ai&include=assembly,lock,checks');
  assert.deepEqual(withSome.catalog.extensions[ASSEMBLY_EXT], snap.catalog.extensions[ASSEMBLY_EXT]);
  assert.deepEqual(withSome.lock, snap.lock);
  assert.deepEqual(withSome.report.checks, snap.report.checks);
  assert.equal(withSome.report.checksDeferred, undefined);
  assert.equal(withSome.report.metadata, undefined);
  assert.deepEqual(withSome.omitted, ['report.metadata']);

  const { body: withMetadata } = await fetchCatalog('?mode=ai&include=metadata');
  assert.deepEqual(withMetadata.report.metadata, snap.report.metadata);
  assert.equal(withMetadata.catalog.extensions[ASSEMBLY_EXT], undefined);
  assert.equal(withMetadata.lock, undefined);
  assert.deepEqual(withMetadata.report.checks, []);
  assert.deepEqual(withMetadata.omitted, [
    `catalog.extensions.${ASSEMBLY_EXT}`,
    'lock',
    'report.checks',
  ]);

  const { body: withAll } = await fetchCatalog('?mode=ai&include=all');
  assert.deepEqual(withAll.catalog.extensions[ASSEMBLY_EXT], snap.catalog.extensions[ASSEMBLY_EXT]);
  assert.deepEqual(withAll.lock, snap.lock);
  assert.deepEqual(withAll.report.checks, snap.report.checks);
  assert.deepEqual(withAll.report.metadata, snap.report.metadata);
  assert.equal(withAll.omitted, undefined);
});

test('UseInAI renders accessible idle markup and workspace.css bounds mobile .ai-link-fallback', () => {
  const prevWindow = (globalThis as any).window;
  (globalThis as any).window = { location: { origin: 'https://viewer.example' } };
  try {
    const html = renderToStaticMarkup(createElement(UseInAI, { catalogId: 'spicygov' }));
    assert.match(html, /class="catalog-ai"/);
    assert.match(html, /aria-live="polite"/);
    assert.match(html, /Use in AI/);
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  }

  const workspaceSrc = readFileSync(resolve(VIEWER_ROOT, 'src/components/Workspace.tsx'), 'utf8');
  assert.match(workspaceSrc, /\?mode=ai/);
  assert.match(workspaceSrc, /className="ai-link-fallback"/);
  assert.equal((workspaceSrc.match(/\{aiButton\}/g) ?? []).length, 2);

  const css = readFileSync(resolve(VIEWER_ROOT, 'src/styles/workspace.css'), 'utf8');
  const mobileBlock = css.slice(css.indexOf('@media (max-width: 760px)'));
  assert.match(mobileBlock, /\.ai-link-fallback\s+input\s*\{[^}]*max-width:\s*100%/);
  assert.match(mobileBlock, /\.ai-link-fallback\s+input\s*\{[^}]*box-sizing:\s*border-box/);
});
