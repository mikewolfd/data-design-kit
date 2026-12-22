import { expect, test } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VIEWER_ROOT = fileURLToPath(new URL('../..', import.meta.url));

function ensureNodeViewerBuild(): void {
  const entryPath = resolve(VIEWER_ROOT, 'dist/server/entry.mjs');
  const cloudflareMarker = resolve(VIEWER_ROOT, 'dist/server/wrangler.json');
  if (!existsSync(entryPath) || existsSync(cloudflareMarker)) {
    execFileSync('npx', ['astro', 'build'], {
      cwd: VIEWER_ROOT,
      env: { ...process.env, DDK_ASTRO_ADAPTER: 'node' },
      stdio: 'pipe',
    });
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function allocateFreePort(): Promise<number> {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address() as net.AddressInfo;
  srv.close();
  await once(srv, 'close');
  return port;
}

async function waitForHttpReady(
  url: string,
  proc?: ChildProcess,
  logs?: readonly string[],
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'not started';
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(
        `Viewer server exited early (code ${proc.exitCode}) before ${url} became ready:\n${(logs ?? []).join('')}`,
      );
    }
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (err: any) {
      lastError = String(err?.message ?? err);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}: ${lastError}\n${(logs ?? []).join('')}`);
}

function buildPointerCatalogFiles(slug: string, catalogObj: Record<string, any>) {
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  const baseLock = JSON.parse(readFileSync(resolve(wsDir, 'catalog.lock.json'), 'utf8'));
  const repBytes = new Uint8Array(readFileSync(resolve(wsDir, 'catalog.report.json')));
  const repSha = sha256Hex(repBytes);
  const enc = new TextEncoder();

  const catBytes = enc.encode(JSON.stringify(catalogObj));
  const catSha = sha256Hex(catBytes);
  const lockObj = structuredClone(baseLock);
  lockObj.extensions['urn:ddk:catalog:output-set'] = lockObj.extensions['urn:ddk:catalog:output-set'].map(
    (entry: any) =>
      entry.path === 'catalog.ddk.json'
        ? { ...entry, sha256: catSha }
        : entry.path === 'catalog.report.json'
          ? { ...entry, sha256: repSha }
          : entry,
  );
  const lockBytes = enc.encode(JSON.stringify(lockObj));
  const lockSha = sha256Hex(lockBytes);
  const manifestObj = {
    schema_version: 'ddk-release-manifest-v1',
    catalog_artifacts: [
      { name: 'catalog.lock.json', remote_key: `releases/${slug}/catalog.lock.json`, sha256: lockSha },
      { name: 'catalog.ddk.json', remote_key: `releases/${slug}/catalog.ddk.json`, sha256: catSha },
      { name: 'catalog.report.json', remote_key: `releases/${slug}/catalog.report.json`, sha256: repSha },
    ],
  };
  const manifestBytes = enc.encode(JSON.stringify(manifestObj));
  const manifestSha = sha256Hex(manifestBytes);
  const pointerBytes = enc.encode(
    JSON.stringify({
      schema_version: 'ddk-remote-pointer-v1',
      catalogId: catalogObj.id,
      release_manifest: {
        remote_key: `releases/${slug}/release.manifest.json`,
        sha256: manifestSha,
      },
    }),
  );

  return new Map<string, Uint8Array>([
    [`ddk-catalogs/${slug}/current.json`, pointerBytes],
    [`releases/${slug}/release.manifest.json`, manifestBytes],
    [`releases/${slug}/catalog.lock.json`, lockBytes],
    [`releases/${slug}/catalog.ddk.json`, catBytes],
    [`releases/${slug}/catalog.report.json`, repBytes],
  ]);
}

function buildCatalogDocument(config: {
  id: string;
  datasets: Array<{
    alias: string;
    id: string;
    title: string;
    props: Array<{ name: string; logicalType?: string; physicalType?: string }>;
    disclosed: string[];
    keyFields: string[];
  }>;
}) {
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  const baseCat = JSON.parse(readFileSync(resolve(wsDir, 'catalog.ddk.json'), 'utf8'));
  const datasetDefinitions: Record<string, any> = {};
  const disclosedDefinitionPaths: Record<string, any[]> = {};
  const identities: any[] = [];

  for (const ds of config.datasets) {
    datasetDefinitions[ds.alias] = {
      name: ds.alias,
      properties: ds.props.map((p) => ({
        name: p.name,
        logicalType: p.logicalType ?? 'string',
        physicalType: p.physicalType ?? 'VARCHAR',
      })),
    };
    disclosedDefinitionPaths[ds.alias] = ds.disclosed.map((field) => [{ field }]);
    identities.push({
      dataset: ds.alias,
      kind: 'key',
      scope: 'all',
      meaning: `${ds.alias} key`,
      fields: ds.keyFields.map((field) => ({ path: [{ field }], virtual: false, physicalType: 'VARCHAR' })),
    });
  }

  baseCat.id = config.id;
  baseCat.datasets = config.datasets.map((ds) => ({
    alias: ds.alias,
    id: ds.id,
    title: ds.title,
    definition: {
      contractId: `c:${ds.alias}`,
      version: '1.0.0',
      object: ds.alias,
      source: { uri: `file://${ds.alias}`, sha256: 'a'.repeat(64) },
    },
  }));
  baseCat.versions = [];
  baseCat.representations = [];
  baseCat.releases = [];
  baseCat.selections = [];
  baseCat.relationships = [];
  baseCat.recipes = [];
  baseCat.identities = identities;
  baseCat.extensions['urn:ddk:catalog:assembly'] = {
    datasetDefinitions,
    disclosedDefinitionPaths,
  };
  return baseCat;
}

test.beforeAll(() => {
  test.setTimeout(90_000);
  ensureNodeViewerBuild();
});

test('single-URL multi-collection search supports SpicyEntities single search, cross-catalog RRF, and inline record inspection', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const ctCat = buildCatalogDocument({
    id: 'urn:congressional-tech:archive:catalog',
    datasets: [
      {
        alias: 'detail',
        id: 'urn:ct:ds:detail',
        title: 'Hearing documents',
        props: [{ name: 'link_key' }, { name: 'title' }, { name: 'body' }],
        disclosed: ['link_key', 'title', 'body'],
        keyFields: ['link_key'],
      },
    ],
  });
  const frCat = buildCatalogDocument({
    id: 'urn:spicy-regs:definition-catalog',
    datasets: [
      {
        alias: 'federal_register_document_bodies',
        id: 'urn:sr:ds:fr-bodies',
        title: 'Federal Register bodies',
        props: [
          { name: 'document_number' },
          { name: 'publication_date', logicalType: 'date', physicalType: 'DATE' },
          { name: 'title' },
          { name: 'body_text' },
          { name: 'body_url' },
        ],
        disclosed: ['document_number', 'publication_date', 'title', 'body_text', 'body_url'],
        keyFields: ['document_number', 'publication_date'],
      },
    ],
  });
  const seCat = buildCatalogDocument({
    id: 'urn:spicyentities:catalog:public',
    datasets: [
      {
        alias: 'organizations',
        id: 'urn:se:ds:organizations',
        title: 'Organizations',
        props: [{ name: 'org_id' }, { name: 'canonical_name' }, { name: 'ein_private' }],
        disclosed: ['org_id', 'canonical_name'],
        keyFields: ['org_id'],
      },
      {
        alias: 'entity-labels',
        id: 'urn:se:ds:entity-labels',
        title: 'Entity labels',
        props: [{ name: 'entity_id' }, { name: 'label_kind' }, { name: 'label' }, { name: 'tenure' }],
        disclosed: ['entity_id', 'label_kind', 'label', 'tenure'],
        keyFields: ['entity_id', 'label_kind', 'label', 'tenure'],
      },
      {
        alias: 'people',
        id: 'urn:se:ds:people',
        title: 'People',
        props: [{ name: 'person_id' }, { name: 'canonical_name' }],
        disclosed: ['person_id', 'canonical_name'],
        keyFields: ['person_id'],
      },
    ],
  });

  const r2Files = new Map<string, Uint8Array>();
  for (const [slug, doc] of [
    ['congressional-tech', ctCat],
    ['spicy-regs', frCat],
    ['spicyentities', seCat],
  ] as const) {
    for (const [key, bytes] of buildPointerCatalogFiles(slug, doc)) {
      r2Files.set(key, bytes);
    }
  }

  const cvByCol: Record<string, string> = {
    ct: '1'.repeat(64),
    federal_register: '2'.repeat(64),
    spicy_entities: '3'.repeat(64),
  };
  const backendSearchBodies: any[] = [];
  const backendRecordRequests: string[] = [];

  const mockBackend = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (url.pathname.startsWith('/r2/')) {
      const key = url.pathname.slice(4);
      const bytes = r2Files.get(key);
      if (!bytes) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(bytes);
      return;
    }

    if (url.pathname === '/v1/catalogs') {
      const col = url.searchParams.get('collection') ?? 'ct';
      const metaByCol: Record<string, any> = {
        ct: {
          collection: 'ct',
          configVersion: cvByCol.ct,
          filterFields: [],
          dateFields: [],
          facetLabels: {},
          preparedFields: { key: 'member_key', title: 'title', url: null, identifiers: null, text: ['body'], date_default: null },
        },
        federal_register: {
          collection: 'federal_register',
          configVersion: cvByCol.federal_register,
          filterFields: [],
          dateFields: [{ name: 'publication_date', column: 'publication_date' }],
          facetLabels: {},
          preparedFields: { key: 'member_key', title: 'title', url: 'source_url', identifiers: null, text: ['body_text'], date_default: 'publication_date' },
        },
        spicy_entities: {
          collection: 'spicy_entities',
          configVersion: cvByCol.spicy_entities,
          filterFields: [],
          dateFields: [],
          facetLabels: {},
          preparedFields: { key: 'member_key', title: 'title', url: null, identifiers: null, text: ['canonical_name', 'label'], date_default: null },
        },
      };
      const meta = metaByCol[col];
      if (!meta) {
        res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `Unknown collection: ${col}` }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(meta));
      return;
    }

    if (url.pathname === '/v1/search') {
      const wire = JSON.parse(bodyText || '{}');
      backendSearchBodies.push(wire);
      if (Array.isArray(wire.collections)) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            collections: wire.collections,
            skippedCollections: [],
            fusion: { method: 'rrf', k: 60, branchLimit: 100 },
            request: wire,
            configVersion: 'f'.repeat(64),
            configVersions: wire.configVersions,
            hasMore: false,
            pageLimitReached: false,
            results: [
              {
                collection: 'ct',
                id: 'archive-documents:hearing-1',
                source_id: 'archive-documents',
                member_key: 'hearing-1',
                title: 'Clean Energy Oversight Hearing',
                score: '14.5',
                rrf_score: '0.016393',
                branch_rank: 1,
                snippet: { text: 'Clean energy grid reliability testimony', field: 'body', source_column: 'body', spans: [[0, 12]] },
              },
              {
                collection: 'federal_register',
                id: 'federal_register_bodies:2026-00900@2026-05-01',
                source_id: 'federal_register_bodies',
                member_key: '2026-00900@2026-05-01',
                title: 'Clean Energy Rulemaking Final Rule',
                source_url: 'https://www.federalregister.gov/d/2026-00900',
                publication_date: '2026-05-01',
                score: '11.2',
                rrf_score: '0.016129',
                branch_rank: 1,
                snippet: { text: 'Clean energy compliance rule text', field: 'body_text', source_column: 'body_text', spans: [[0, 12]] },
              },
              {
                collection: 'spicy_entities',
                id: 'organizations:org:acme',
                source_id: 'organizations',
                member_key: 'org:acme',
                title: 'Acme Clean Energy LLC',
                score: '10.1',
                rrf_score: '0.015873',
                branch_rank: 1,
                snippet: { text: 'Acme Clean Energy LLC', field: 'canonical_name', source_column: 'canonical_name', spans: [[5, 17]] },
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          collection: wire.collection ?? 'spicy_entities',
          configVersion: wire.configVersion,
          request: wire,
          hasMore: false,
          pageLimitReached: false,
          results: [
            {
              collection: 'spicy_entities',
              id: 'organizations:org:acme',
              source_id: 'organizations',
              member_key: 'org:acme',
              title: 'Acme Clean Energy LLC',
              score: '13.42',
              snippet: { text: 'Acme Clean Energy LLC', field: 'canonical_name', source_column: 'canonical_name', spans: [[0, 4]] },
            },
          ],
        }),
      );
      return;
    }

    if (url.pathname === '/v1/facets') {
      const wire = JSON.parse(bodyText || '{}');
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          collection: wire.collection,
          configVersion: wire.configVersion,
          request: wire.request,
          facets: {},
        }),
      );
      return;
    }

    if (url.pathname === '/v1/record') {
      backendRecordRequests.push(`${url.pathname}${url.search}`);
      const col = url.searchParams.get('collection');
      const id = url.searchParams.get('id');
      if (col === 'spicy_entities' && id === 'organizations:org:acme') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            configVersion: cvByCol.spicy_entities,
            id,
            source_id: 'organizations',
            member_key: 'org:acme',
            record: {
              org_id: 'org:acme',
              canonical_name: 'Acme Clean Energy LLC',
              ein_private: '99-0000000-SECRET',
            },
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }));
      return;
    }

    res.writeHead(404).end('not found');
  });

  mockBackend.listen(0, '127.0.0.1');
  await once(mockBackend, 'listening');
  const mockPort = (mockBackend.address() as net.AddressInfo).port;
  const r2Base = `http://127.0.0.1:${mockPort}/r2`;
  const sereneUrl = `http://127.0.0.1:${mockPort}`;

  const registrations = [
    {
      id: 'congressional-tech',
      prefix: '',
      publicBaseUrl: r2Base,
      pointerKey: 'ddk-catalogs/congressional-tech/current.json',
      navigationLabel: 'Congressional Tech',
      audience: 'public',
      searchCollection: 'ct',
      searchSourceMap: {
        'archive-documents': {
          dataset: 'detail',
          keyFields: ['link_key'],
          keyEncoding: 'raw',
          allowSnippetFields: ['body'],
          directTextFields: ['body'],
        },
      },
    },
    {
      id: 'spicy-regs',
      prefix: '',
      publicBaseUrl: r2Base,
      pointerKey: 'ddk-catalogs/spicy-regs/current.json',
      navigationLabel: 'SpicyGov',
      audience: 'public',
      searchCollection: 'federal_register',
      searchSourceMap: {
        federal_register_bodies: {
          dataset: 'federal_register_document_bodies',
          keyFields: ['document_number', 'publication_date'],
          keyEncoding: 'at',
          sourceUrlField: 'body_url',
          directTextFields: ['body_text'],
        },
      },
    },
    {
      id: 'spicyentities',
      catalogId: 'urn:spicyentities:catalog:public',
      prefix: '',
      publicBaseUrl: r2Base,
      pointerKey: 'ddk-catalogs/spicyentities/current.json',
      navigationLabel: 'SpicyEntities',
      audience: 'public',
      searchCollection: 'spicy_entities',
      searchSourceMap: {
        organizations: {
          dataset: 'organizations',
          keyFields: ['org_id'],
          keyEncoding: 'raw',
          directTextFields: ['canonical_name'],
          snippetSourceFields: { title: ['canonical_name'] },
        },
        entity_labels: {
          dataset: 'entity-labels',
          keyFields: ['entity_id', 'label_kind', 'label', 'tenure'],
          keyEncoding: 'at',
          directTextFields: ['label'],
          snippetSourceFields: { title: ['label'] },
        },
        people: {
          dataset: 'people',
          keyFields: ['person_id'],
          keyEncoding: 'raw',
          directTextFields: ['canonical_name'],
          snippetSourceFields: { title: ['canonical_name'] },
        },
      },
    },
  ];

  const viewerPort = await allocateFreePort();
  const viewerUrl = `http://127.0.0.1:${viewerPort}`;
  let viewerProc: ChildProcess | undefined;
  const viewerLogs: string[] = [];

  try {
    viewerProc = spawn(process.execPath, ['dist/server/entry.mjs'], {
      cwd: VIEWER_ROOT,
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(viewerPort),
        NO_PROXY: '127.0.0.1,localhost,::1',
        DDK_PLATFORM: 'cloudflare',
        DDK_R2_PUBLIC_URL: r2Base,
        DDK_SERENEDB_URL: sereneUrl,
        DDK_CATALOG_REGISTRATIONS: JSON.stringify(registrations),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    viewerProc.stdout?.on('data', (d) => viewerLogs.push(String(d)));
    viewerProc.stderr?.on('data', (d) => viewerLogs.push(String(d)));

    await waitForHttpReady(`${viewerUrl}/api/catalogs`, viewerProc, viewerLogs);

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${viewerUrl}/workbench?catalog=spicyentities&dataset=organizations&tab=Search`);

    // 1) Verify Scope selector lists SpicyEntities datasets AND cross-catalog RRF option
    const scopeSelect = page.getByRole('combobox', { name: 'Scope', exact: true });
    await expect(scopeSelect).toBeVisible();
    await expect(scopeSelect).toHaveValue('organizations');
    await expect(scopeSelect.locator('optgroup[label="Cross-catalog"] option')).toHaveText(
      'All indexed catalogs (RRF)',
    );

    // 2) Single-catalog search on SpicyEntities -> org_id locator + inline Inspect record
    await page.getByRole('searchbox', { name: 'Search terms' }).fill('Acme');
    await page.getByRole('button', { name: 'Search records' }).click();

    const singleCard = page.locator('.search-hit-card').first();
    await expect(singleCard).toContainText('Acme Clean Energy LLC');
    await expect(singleCard).toContainText('org_id: org:acme');
    await expect(singleCard).toContainText('BM25 13.42');

    await singleCard.getByRole('button', { name: 'Inspect record' }).click();
    const drawer = singleCard.getByRole('region', { name: 'Matched record details' });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('org:acme');
    await expect(drawer).toContainText('Acme Clean Energy LLC');
    await expect(drawer).not.toContainText('99-0000000-SECRET');
    expect(backendRecordRequests.some((r) => r.includes('collection=spicy_entities'))).toBe(true);

    // 3) Switch Scope to "All indexed catalogs (RRF)" and run cross-catalog search
    await scopeSelect.selectOption('__all_catalogs__');
    await expect(page.getByText('Facets are available when searching a single catalog.')).toBeVisible();

    const apiSearchCalls: any[] = [];
    let apiFacetsCalls = 0;
    page.on('request', (req) => {
      const path = new URL(req.url()).pathname;
      if (path === '/api/search' && req.method() === 'POST') {
        apiSearchCalls.push(req.postDataJSON());
      } else if (path === '/api/facets') {
        apiFacetsCalls++;
      }
    });

    await page.getByRole('searchbox', { name: 'Search terms' }).fill('clean energy');
    await page.getByRole('button', { name: 'Search records' }).click();

    const cards = page.locator('.search-hit-card');
    await expect(cards).toHaveCount(3);
    expect(apiSearchCalls.length).toBe(1);
    expect(apiSearchCalls[0].catalogIds).toBe('all');
    expect(apiFacetsCalls).toBe(0);

    // Verify backend received ONE federated POST /v1/search across all 3 collections
    const fedWire = backendSearchBodies.find((b) => Array.isArray(b.collections));
    expect(fedWire).toBeTruthy();
    expect(fedWire.collections).toEqual(['ct', 'federal_register', 'spicy_entities']);
    expect(fedWire.collection_scopes.spicy_entities.search_fields).toEqual({
      by_source: {
        organizations: { text: ['canonical_name'], include_title: true, include_identifiers: false },
        people: { text: ['canonical_name'], include_title: true, include_identifiers: false },
        entity_labels: { text: ['label'], include_title: true, include_identifiers: false },
      },
    });

    // Verify mixed CT + FR + SpicyEntities cards with Catalog badges + RRF chips
    await expect(cards.nth(0)).toContainText('Catalog: Congressional Tech');
    await expect(cards.nth(0)).toContainText('RRF 0.0164');
    await expect(cards.nth(1)).toContainText('Catalog: SpicyGov');
    await expect(cards.nth(1)).toContainText('RRF 0.0161');
    await expect(cards.nth(2)).toContainText('Catalog: SpicyEntities');
    await expect(cards.nth(2)).toContainText('RRF 0.0159');

    // 4) Click "Inspect record" on the SpicyEntities hit from cross-catalog results
    const crossSeCard = cards.nth(2);
    await crossSeCard.getByRole('button', { name: 'Inspect record' }).click();
    const crossDrawer = crossSeCard.getByRole('region', { name: 'Matched record details' });
    await expect(crossDrawer).toBeVisible();
    await expect(crossDrawer).toContainText('Acme Clean Energy LLC');
    await expect(crossDrawer).not.toContainText('99-0000000-SECRET');
    expect(apiSearchCalls[1]).toEqual({
      catalogId: 'spicyentities',
      recordId: 'organizations:org:acme',
    });

    expect(pageErrors).toEqual([]);
  } finally {
    if (viewerProc && !viewerProc.killed) {
      viewerProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      if (viewerProc.exitCode === null) viewerProc.kill('SIGKILL');
    }
    mockBackend.close();
  }
});

test('per-source searchCollection routes Scope switching, facets, record inspection, and cross-catalog RRF fan-out', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const ctCat = buildCatalogDocument({
    id: 'urn:congressional-tech:archive:catalog',
    datasets: [
      {
        alias: 'detail',
        id: 'urn:ct:ds:detail',
        title: 'Hearing documents',
        props: [{ name: 'link_key' }, { name: 'title' }, { name: 'body' }],
        disclosed: ['link_key', 'title', 'body'],
        keyFields: ['link_key'],
      },
    ],
  });
  const spicyRegsCat = buildCatalogDocument({
    id: 'urn:spicyregs:catalog:public',
    datasets: [
      {
        alias: 'state-comments',
        id: 'urn:sr:ds:state-comments',
        title: 'State comments',
        props: [
          { name: 'comment_id' },
          { name: 'title' },
          { name: 'comment_body' },
          { name: 'state', logicalType: 'array', physicalType: 'VARCHAR[]' },
          { name: 'private_email' },
        ],
        disclosed: ['comment_id', 'title', 'comment_body', 'state'],
        keyFields: ['comment_id'],
      },
      {
        alias: 'fcc-filings',
        id: 'urn:sr:ds:fcc-filings',
        title: 'FCC filings',
        props: [
          { name: 'filing_id' },
          { name: 'title' },
          { name: 'filing_text' },
          { name: 'proceeding_code', logicalType: 'array', physicalType: 'VARCHAR[]' },
          { name: 'private_phone' },
        ],
        disclosed: ['filing_id', 'title', 'filing_text', 'proceeding_code'],
        keyFields: ['filing_id'],
      },
    ],
  });
  // Add element grants for array filter columns
  spicyRegsCat.extensions['urn:ddk:catalog:assembly'].disclosedDefinitionPaths['state-comments'].push([
    { field: 'state' },
    { each: true },
  ]);
  spicyRegsCat.extensions['urn:ddk:catalog:assembly'].disclosedDefinitionPaths['fcc-filings'].push([
    { field: 'proceeding_code' },
    { each: true },
  ]);

  const r2Files = new Map<string, Uint8Array>();
  for (const [slug, doc] of [
    ['congressional-tech', ctCat],
    ['spicyregs', spicyRegsCat],
  ] as const) {
    for (const [k, v] of buildPointerCatalogFiles(slug, doc)) {
      r2Files.set(k, v);
    }
  }

  const cvCt = '1'.repeat(64);
  const cvSc = '2'.repeat(64);
  const cvFcc = '3'.repeat(64);
  const backendSearchBodies: any[] = [];
  const backendFacetBodies: any[] = [];
  const backendRecordRequests: string[] = [];

  const mockBackend = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname.startsWith('/r2/')) {
      const key = reqUrl.pathname.slice('/r2/'.length);
      const bytes = r2Files.get(key);
      if (!bytes) {
        res.writeHead(404);
        res.end('missing');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(bytes);
      return;
    }

    if (reqUrl.pathname === '/serene/v1/catalogs') {
      const col = reqUrl.searchParams.get('collection') ?? 'ct';
      if (col === 'ct') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            collection: 'ct',
            configVersion: cvCt,
            filterFields: [],
            dateFields: [],
            facetLabels: {},
            preparedFields: { key: 'member_key', title: 'title', url: null, text: ['body'], identifiers: null, date_default: null },
          }),
        );
        return;
      }
      if (col === 'state_comments') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            collection: 'state_comments',
            configVersion: cvSc,
            filterFields: [{ name: 'state', column: 'state', label: 'State' }],
            dateFields: [],
            facetLabels: { state: { CA: 'California' } },
            preparedFields: { key: 'member_key', title: 'title', url: null, text: ['comment_body'], identifiers: null, date_default: null },
          }),
        );
        return;
      }
      if (col === 'fcc_filings') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            collection: 'fcc_filings',
            configVersion: cvFcc,
            filterFields: [{ name: 'proceeding_code', column: 'proceeding_code', label: 'Proceeding' }],
            dateFields: [],
            facetLabels: { proceeding_code: { '17-108': 'Restoring Internet Freedom' } },
            preparedFields: { key: 'member_key', title: 'title', url: null, text: ['filing_text'], identifiers: null, date_default: null },
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `Unknown collection: ${col}` }));
      return;
    }

    if (reqUrl.pathname === '/serene/v1/record') {
      backendRecordRequests.push(reqUrl.search);
      const col = reqUrl.searchParams.get('collection');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (col === 'fcc_filings') {
        res.end(
          JSON.stringify({
            configVersion: cvFcc,
            id: 'fcc_filings:ecfs-900',
            source_id: 'fcc_filings',
            member_key: 'ecfs-900',
            title: 'FCC Broadband Filing',
            record: {
              filing_id: 'ecfs-900',
              title: 'FCC Broadband Filing',
              private_phone: '555-SECRET-PHONE',
            },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          configVersion: cvSc,
          id: 'state_comments:ca-42',
          source_id: 'state_comments',
          member_key: 'ca-42',
          title: 'California Utility Comment',
          record: {
            comment_id: 'ca-42',
            title: 'California Utility Comment',
            private_email: 'hidden-email@example.org',
          },
        }),
      );
      return;
    }

    if (reqUrl.pathname === '/serene/v1/search' || reqUrl.pathname === '/serene/v1/facets') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (reqUrl.pathname === '/serene/v1/facets') {
          backendFacetBodies.push(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          if (body.collection === 'fcc_filings') {
            res.end(
              JSON.stringify({
                collection: 'fcc_filings',
                request: body.request,
                field: body.field,
                configVersion: cvFcc,
                values: [{ value: '17-108', count: 12 }],
                missingCount: 0,
                hasMore: false,
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              collection: 'state_comments',
              request: body.request,
              field: body.field,
              configVersion: cvSc,
              values: [{ value: 'CA', count: 7 }],
              missingCount: 0,
              hasMore: false,
            }),
          );
          return;
        }
        backendSearchBodies.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        if (Array.isArray(body.collections)) {
          res.end(
            JSON.stringify({
              collections: body.collections,
              skippedCollections: [],
              fusion: { method: 'rrf', k: 60, branchLimit: 100 },
              request: body,
              configVersion: 'f'.repeat(64),
              configVersions: body.configVersions,
              hasMore: false,
              results: [
                {
                  collection: 'ct',
                  id: 'archive-documents:ct-1',
                  source_id: 'archive-documents',
                  member_key: 'ct-1',
                  title: 'Broadband Oversight Hearing',
                  rrf_score: '0.0164',
                  branch_rank: 1,
                },
                {
                  collection: 'state_comments',
                  id: 'state_comments:ca-42',
                  source_id: 'state_comments',
                  member_key: 'ca-42',
                  title: 'California Utility Comment',
                  rrf_score: '0.0161',
                  branch_rank: 1,
                },
                {
                  collection: 'fcc_filings',
                  id: 'fcc_filings:ecfs-900',
                  source_id: 'fcc_filings',
                  member_key: 'ecfs-900',
                  title: 'FCC Broadband Filing',
                  rrf_score: '0.0159',
                  branch_rank: 1,
                },
              ],
            }),
          );
          return;
        }
        if (body.collection === 'fcc_filings') {
          res.end(
            JSON.stringify({
              collection: 'fcc_filings',
              configVersion: cvFcc,
              request: body,
              hasMore: false,
              results: [
                {
                  collection: 'fcc_filings',
                  id: 'fcc_filings:ecfs-900',
                  source_id: 'fcc_filings',
                  member_key: 'ecfs-900',
                  title: 'FCC Broadband Filing',
                  score: '14.50',
                  snippet: { field: 'filing_text', source_column: 'filing_text', text: 'broadband filing text' },
                },
              ],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            collection: 'state_comments',
            configVersion: cvSc,
            request: body,
            hasMore: false,
            results: [
              {
                collection: 'state_comments',
                id: 'state_comments:ca-42',
                source_id: 'state_comments',
                member_key: 'ca-42',
                title: 'California Utility Comment',
                score: '11.20',
                snippet: { field: 'comment_body', source_column: 'comment_body', text: 'state comment body' },
              },
            ],
          }),
        );
      });
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  const backendPort = await allocateFreePort();
  mockBackend.listen(backendPort, '127.0.0.1');
  await once(mockBackend, 'listening');

  const r2Base = `http://127.0.0.1:${backendPort}/r2`;
  const sereneUrl = `http://127.0.0.1:${backendPort}/serene`;

  const registrations = [
    {
      id: 'congressional-tech',
      prefix: '',
      publicBaseUrl: r2Base,
      pointerKey: 'ddk-catalogs/congressional-tech/current.json',
      navigationLabel: 'Congressional Tech',
      allowInsecureRemoteHttp: true,
      searchCollection: 'ct',
      searchSourceMap: {
        'archive-documents': { dataset: 'detail', keyFields: ['link_key'], keyEncoding: 'raw', directTextFields: ['body'] },
      },
    },
    {
      id: 'spicyregs',
      prefix: '',
      publicBaseUrl: r2Base,
      pointerKey: 'ddk-catalogs/spicyregs/current.json',
      navigationLabel: 'SpicyRegs',
      allowInsecureRemoteHttp: true,
      searchCollection: 'state_comments',
      searchSourceMap: {
        state_comments: {
          dataset: 'state-comments',
          keyFields: ['comment_id'],
          keyEncoding: 'raw',
          directTextFields: ['comment_body'],
        },
        fcc_filings: {
          dataset: 'fcc-filings',
          searchCollection: 'fcc_filings',
          keyFields: ['filing_id'],
          keyEncoding: 'raw',
          directTextFields: ['filing_text'],
        },
      },
    },
  ];

  const viewerPort = await allocateFreePort();
  const viewerUrl = `http://127.0.0.1:${viewerPort}`;
  let viewerProc: ChildProcess | undefined;
  const viewerLogs: string[] = [];

  try {
    viewerProc = spawn(process.execPath, ['dist/server/entry.mjs'], {
      cwd: VIEWER_ROOT,
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(viewerPort),
        NO_PROXY: '127.0.0.1,localhost,::1',
        DDK_PLATFORM: 'cloudflare',
        DDK_R2_PUBLIC_URL: r2Base,
        DDK_SERENEDB_URL: sereneUrl,
        DDK_CATALOG_REGISTRATIONS: JSON.stringify(registrations),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    viewerProc.stdout?.on('data', (d) => viewerLogs.push(String(d)));
    viewerProc.stderr?.on('data', (d) => viewerLogs.push(String(d)));

    await waitForHttpReady(`${viewerUrl}/api/catalogs`, viewerProc, viewerLogs);

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${viewerUrl}/workbench?catalog=spicyregs&dataset=state-comments&tab=Search`);

    const scopeSelect = page.getByRole('combobox', { name: 'Scope', exact: true });
    await expect(scopeSelect).toHaveValue('state_comments');

    // 1) Search state_comments -> routes to state_comments collection + facets + record
    await page.getByRole('searchbox', { name: 'Search terms' }).fill('utility');
    await page.getByRole('button', { name: 'Search records' }).click();

    const scCard = page.locator('.search-hit-card').first();
    await expect(scCard).toContainText('California Utility Comment');
    await expect(page.getByRole('button', { name: 'California (7)' })).toBeVisible();
    expect(backendSearchBodies.at(-1)?.collection).toBe('state_comments');
    expect(backendFacetBodies.at(-1)?.collection).toBe('state_comments');

    await scCard.getByRole('button', { name: 'Inspect record' }).click();
    await expect(scCard.getByRole('region', { name: 'Matched record details' })).toContainText('ca-42');
    await expect(scCard.getByRole('region', { name: 'Matched record details' })).not.toContainText('hidden-email@example.org');
    expect(backendRecordRequests.at(-1)).toContain('collection=state_comments');

    // 2) Switch Scope to fcc_filings -> seamlessly routes /api/search, /api/facets, and /api/record to fcc_filings!
    await scopeSelect.selectOption('fcc_filings');
    await page.getByRole('searchbox', { name: 'Search terms' }).fill('broadband');
    await page.getByRole('button', { name: 'Search records' }).click();

    const fccCard = page.locator('.search-hit-card').first();
    await expect(fccCard).toContainText('FCC Broadband Filing');
    await expect(page.getByRole('button', { name: 'Restoring Internet Freedom (12)' })).toBeVisible();
    expect(backendSearchBodies.at(-1)?.collection).toBe('fcc_filings');
    expect(backendFacetBodies.at(-1)?.collection).toBe('fcc_filings');

    await fccCard.getByRole('button', { name: 'Inspect record' }).click();
    await expect(fccCard.getByRole('region', { name: 'Matched record details' })).toContainText('ecfs-900');
    await expect(fccCard.getByRole('region', { name: 'Matched record details' })).not.toContainText('555-SECRET-PHONE');
    expect(backendRecordRequests.at(-1)).toContain('collection=fcc_filings');

    // 3) Switch Scope to "All indexed catalogs (RRF)" -> ONE federated search across ct + state_comments + fcc_filings!
    // Also verify switching to __all_catalogs__ does NOT fire an unused /api/search?catalogs=1 fan-out.
    const catalogsMetaRequestsInAllMode: string[] = [];
    page.on('request', (req) => {
      const reqUrl = new URL(req.url());
      if (reqUrl.pathname === '/api/search' && reqUrl.searchParams.get('catalogs') === '1') {
        catalogsMetaRequestsInAllMode.push(reqUrl.search);
      }
    });
    await scopeSelect.selectOption('__all_catalogs__');
    await page.getByRole('searchbox', { name: 'Search terms' }).fill('broadband');
    await page.getByRole('button', { name: 'Search records' }).click();

    const cards = page.locator('.search-hit-card');
    await expect(cards).toHaveCount(3);
    expect(catalogsMetaRequestsInAllMode).toEqual([]);
    const fedWire = backendSearchBodies.find((b) => Array.isArray(b.collections));
    expect(fedWire?.collections).toEqual(['ct', 'state_comments', 'fcc_filings']);
    await expect(cards.nth(1)).toContainText('Catalog: SpicyRegs');
    await expect(cards.nth(1)).toContainText('state-comments');
    await expect(cards.nth(2)).toContainText('Catalog: SpicyRegs');
    await expect(cards.nth(2)).toContainText('fcc-filings');

    // Inspect record directly on the cross-catalog fcc_filings hit
    await cards.nth(2).getByRole('button', { name: 'Inspect record' }).click();
    await expect(cards.nth(2).getByRole('region', { name: 'Matched record details' })).toContainText('ecfs-900');
    await expect(cards.nth(2).getByRole('region', { name: 'Matched record details' })).not.toContainText('555-SECRET-PHONE');
    expect(backendRecordRequests.at(-1)).toContain('collection=fcc_filings');

    expect(pageErrors).toEqual([]);
  } finally {
    if (viewerProc && !viewerProc.killed) {
      viewerProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      if (viewerProc.exitCode === null) viewerProc.kill('SIGKILL');
    }
    mockBackend.close();
  }
});
