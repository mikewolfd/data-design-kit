import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { exactObjectEntries, exactObjectField, exactStringify, parseMetadata } from '../../src/domain/exact';
import type { CatalogSnapshot, ExactObject, ReadResult, SearchSourceMapTarget } from '../../src/domain/types';
import { GET as catalogByIdGet } from '../../src/pages/api/catalogs/[id]';
import { POST as facetsPost } from '../../src/pages/api/facets';
import { GET as icebergGet } from '../../src/pages/api/iceberg/[...path]';
import { handleMcpRequest } from '../../src/pages/api/mcp';
import { GET as searchGet, POST as searchPost } from '../../src/pages/api/search';
import {
  CloudflareEdgeCatalogService,
  CloudflareR2ObjectStore,
  type CloudflareCatalogRegistrationConfig,
  EdgeViewerError,
  parseCloudflareRegistrations,
  sha256HexWeb,
} from '../../src/server/cloudflare-platform';
import {
  createPlatformContainer,
  resolveRequestContainer,
  setTestPlatformContainer,
} from '../../src/server/container';
import { parseSearchSourceTarget, resolveEffectiveSearchSources, resolveSearchSources } from '../../src/domain/search-source';
import { buildCatalogMaps, resolveKeyDisclosure, sanitizeSearchHit,
  sanitizeSearchRecord, validateCatalogMetadata, validatePredicatesAgainstAllowed } from '../../src/server/serenedb-policy';
import { queryRemoteParquetShards } from '../../src/server/hyparquet-shards';
import { projectExactRowByFieldPaths } from '../../src/server/read-disclosure';
import { ViewerError } from '../../src/server/shared';
import { DigitalOceanDropletSearchHost } from '../../src/server/digitalocean-host';
import type { CloudflareR2BucketLike } from '../../src/server/ports';
import {
  decodeSereneDbMemberKey,
  normalizeSereneDbSourceId,
  SearchServiceError,
  SereneDbSearchClient,
} from '../../src/server/serenedb-search';

/** Canonical SpicyEntities remote-pointer registration shape for multi-collection DDK deployments. */
function createSpicyEntitiesRegistration(
  overrides: Partial<CloudflareCatalogRegistrationConfig> = {},
): CloudflareCatalogRegistrationConfig {
  return {
    id: 'spicyentities',
    catalogId: 'urn:spicyentities:catalog:public',
    prefix: '',
    publicBaseUrl: 'https://data.spicygov.ai',
    pointerKey: 'ddk-catalogs/spicyentities/current.json',
    navigationLabel: 'SpicyEntities',
    navigationDescription:
      'Publishable federal officials, agencies, contractors, SEC issuers, FEC committees, and institutional relationships.',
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
    ...overrides,
  };
}

const VIEWER_ROOT = fileURLToPath(new URL('../..', import.meta.url));

function wireMetadata(overrides: Record<string, any> = {}) {
  return {
    configVersion: 'a'.repeat(64),
    filterFields: [],
    dateFields: [],
    ...overrides,
    preparedFields: {
      key: 'member_key', title: null, url: null, identifiers: null, text: ['body'], date_default: null,
      ...overrides.preparedFields,
    },
  };
}

class MockR2Bucket implements CloudflareR2BucketLike {
  readonly objects = new Map<string, { bytes: Uint8Array; etag: string; contentType?: string }>();
  readonly rangeReads: Array<{ key: string; offset?: number; length?: number }> = [];
  readonly headCalls: string[] = [];

  put(key: string, bytes: Uint8Array, etag: string, contentType?: string) {
    this.objects.set(key.replace(/^\/+/, ''), { bytes, etag, contentType });
  }

  async head(key: string) {
    this.headCalls.push(key);
    const found = this.objects.get(key);
    if (!found) return null;
    return {
      etag: found.etag,
      size: found.bytes.byteLength,
      httpMetadata: found.contentType ? { contentType: found.contentType } : undefined,
    };
  }

  async get(
    key: string,
    options?: {
      range?: { offset: number; length: number };
      onlyIf?: { etagMatches?: string };
    },
  ) {
    const found = this.objects.get(key);
    if (!found) return null;
    if (options?.onlyIf?.etagMatches && options.onlyIf.etagMatches !== found.etag) {
      return null;
    }
    this.rangeReads.push({
      key,
      offset: options?.range?.offset,
      length: options?.range?.length,
    });
    const slice = options?.range
      ? found.bytes.subarray(
          options.range.offset,
          options.range.offset + options.range.length,
        )
      : found.bytes;
    return {
      etag: found.etag,
      size: slice.byteLength,
      httpMetadata: found.contentType ? { contentType: found.contentType } : undefined,
      async arrayBuffer() {
        return slice.buffer.slice(
          slice.byteOffset,
          slice.byteOffset + slice.byteLength,
        ) as ArrayBuffer;
      },
    };
  }
}

test('createPlatformContainer defaults to cloudflare provider and R2 + SereneDB bindings', async () => {
  const bucket = new MockR2Bucket();
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  const membersBytes = new Uint8Array(
    readFileSync(resolve(VIEWER_ROOT, 'fixtures/congress-data/members.parquet')),
  );
  const parquetSha = await sha256HexWeb(membersBytes);
  const wsCat = JSON.parse(readFileSync(resolve(wsDir, 'catalog.ddk.json'), 'utf8'));
  const wsLock = JSON.parse(readFileSync(resolve(wsDir, 'catalog.lock.json'), 'utf8'));
  const repBytes = new Uint8Array(readFileSync(resolve(wsDir, 'catalog.report.json')));
  const obsProps = wsCat.extensions['urn:ddk:catalog:assembly'].datasetDefinitions.observations.properties;
  obsProps.splice(
    0,
    obsProps.length,
    { name: 'bioguide_id', logicalType: 'string', physicalType: 'VARCHAR' },
    { name: 'name', logicalType: 'string', physicalType: 'VARCHAR' },
  );
  wsCat.extensions['urn:ddk:catalog:assembly'].disclosedDefinitionPaths.observations =
    obsProps.map(({ name }: { name: string }) => [{ field: name }]);
  wsCat.representations[0].mediaType = 'application/vnd.apache.parquet';
  wsCat.representations[0].location = 'r2://ddk-catalog/watershed/data/members.parquet';
  wsLock.files = wsLock.files.map((entry: any) =>
    entry.identity === wsCat.representations[0].id
      ? { ...entry, path: 'data/members.parquet', sha256: parquetSha, sizeBytes: membersBytes.byteLength }
      : entry,
  );
  const catBytes = new TextEncoder().encode(JSON.stringify(wsCat));
  const catSha = await sha256HexWeb(catBytes);
  const repSha = await sha256HexWeb(repBytes);
  wsLock.extensions['urn:ddk:catalog:output-set'] = wsLock.extensions['urn:ddk:catalog:output-set'].map(
    (entry: any) =>
      entry.path === 'catalog.ddk.json'
        ? { ...entry, sha256: catSha }
        : entry.path === 'catalog.report.json'
          ? { ...entry, sha256: repSha }
          : entry,
  );
  const lockBytes = new TextEncoder().encode(JSON.stringify(wsLock));
  const patchedLockSha = await sha256HexWeb(lockBytes);
  bucket.put('watershed/catalog.lock.json', lockBytes, '"etag-l"', 'application/json');
  bucket.put('watershed/catalog.ddk.json', catBytes, '"etag-c"', 'application/json');
  bucket.put('watershed/catalog.report.json', repBytes, '"etag-r"', 'application/json');
  bucket.put('watershed/data/members.parquet', membersBytes, '"etag-v1"', 'application/vnd.apache.parquet');

  const container = createPlatformContainer({
    env: {
      DDK_R2_BUCKET: bucket,
      DDK_SERENEDB_URL: 'https://serenedb-droplet.example.org',
      DDK_CATALOG_REGISTRATIONS: JSON.stringify([
        {
          id: 'watershed',
          prefix: 'watershed',
          lockSha256: patchedLockSha,
          navigationLabel: 'Watershed Edge',
        },
      ]),
    },
  });

  assert.equal(container.provider, 'cloudflare');
  assert.equal(container.searchHostProvider, 'digitalocean');
  assert.equal(container.searchHost.provider, 'digitalocean');
  assert.equal(container.searchEngine.isConfigured(), true);

  const doHost = new DigitalOceanDropletSearchHost({
    apiToken: 'dop_v1_secret_ts_token',
    dropletTag: 'ddk-serenedb',
    networkScope: 'private',
    scheme: 'http',
    port: 8090,
    fetchImpl: async (input, init) => {
      assert.equal((init?.headers as any)?.authorization, 'Bearer dop_v1_secret_ts_token');
      assert.ok(String(input).includes('tag_name=ddk-serenedb'));
      return new Response(
        JSON.stringify({
          droplets: [
            {
              id: 991122,
              name: 'serenedb-do-01',
              status: 'active',
              size_slug: 's-4vcpu-8gb',
              region: { slug: 'nyc3' },
              tags: ['ddk-serenedb'],
              networks: {
                v4: [
                  { ip_address: '10.108.0.19', type: 'private' },
                  { ip_address: '198.51.100.19', type: 'public' },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(await doHost.resolveEndpoint(), 'http://10.108.0.19:8090');
  const rollout = doHost.buildRolloutPlan({ lockSha256: 'a'.repeat(64), datasetCount: 4, rebuild: true });
  assert.equal(rollout.provider, 'digitalocean');
  assert.equal(rollout.egressModel, 'cloudflare-r2-zero-egress');

  const snapshot = await container.catalogService.snapshot('watershed');
  assert.equal(snapshot.id, 'watershed');
  assert.equal(snapshot.capabilities.search, false);

  const obsVer = snapshot.catalog.versions.find((v) => v.dataset === 'observations')!;
  const obsRep = snapshot.catalog.representations.find((r) => r.version === obsVer.id)!;
  const page = (await container.catalogService.read({
    catalogId: 'watershed',
    catalogSha256: snapshot.identity.catalogSha256,
    datasetId: snapshot.catalog.datasets.find((d) => d.alias === 'observations')!.id,
    versionId: obsVer.id,
    representationId: obsRep.id,
    limit: 2,
    offset: 0,
  })) as any;
  assert.equal(page.status, 'ok');
  assert.equal(page.rows.length, 2);
  assert.ok(bucket.rangeReads.some((r) => r.length !== undefined));

  // Verify direct r2Key without datasetId binding is refused cleanly
  await assert.rejects(
    () => container.catalogService.read({ catalogId: 'watershed', r2Key: 'watershed/data/members.parquet' }),
    (err: any) => typeof err?.status === 'number' && err.status >= 400,
  );

  // Verify ETag mutation refuses with 412 upstream_mutated
  const r2Store = new CloudflareR2ObjectStore({ bucket });
  await assert.rejects(
    () =>
      r2Store.getBytes('watershed/data/members.parquet', {
        offset: 0,
        length: 4,
        ifMatch: '"stale-etag"',
      }),
    (err: any) => err instanceof EdgeViewerError && err.code === 'upstream_mutated' && err.status === 412,
  );
});

test('SereneDbSearchClient handles remote Droplet HTTPS + CF-Access headers, 409 refresh, PII redaction, and 503 outage isolation', async () => {
  const seenRequests: Array<{ url: string; init: RequestInit }> = [];
  let searchCallCount = 0;

  const client = new SereneDbSearchClient({
    baseUrl: 'https://serenedb.droplet.example.org/',
    bearerToken: 'super-secret-bearer-token-999',
    cfAccessClientId: 'cf-client-id-abc',
    cfAccessClientSecret: 'cf-client-secret-xyz',
    fetchImpl: async (input, init) => {
      const url = String(input);
      seenRequests.push({ url, init: init ?? {} });
      if (url.endsWith('/v1/catalogs')) {
        return new Response(JSON.stringify(wireMetadata({ configVersion: '2'.repeat(64), filterFields: [{ name: 'chamber', column: 'chamber' }] })), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/v1/search')) {
        searchCallCount++;
        if (searchCallCount === 1) {
          return new Response(JSON.stringify({ error: 'stale configVersion' }), { status: 409 });
        }
        return new Response(
          JSON.stringify({
            configVersion: '2'.repeat(64),
            hasMore: false,
            request: JSON.parse(String(init?.body)),
            results: [
              {
                id: 'legislative--bills:119:hr-42',
                source_id: 'legislative--bills',
                member_key: '119:hr-42',
                title: 'Clean Water Restoration Act',
                score: 8.75,
                snippet: {
                  field: 'internal_reviewer_email',
                  text: 'Contact reviewer@agency.gov for internal draft.',
                  highlights: [[8, 27]],
                },
                facets: {
                  chamber: ['House'],
                  internal_reviewer_email: 'reviewer@agency.gov',
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    },
  });

  assert.equal(normalizeSereneDbSourceId('legislative/bills'), 'legislative--bills');
  assert.deepEqual(
    decodeSereneDbMemberKey('119:hr-42', [
      { name: 'congress', logicalType: 'integer' },
      { name: 'bill_slug', logicalType: 'string' },
    ]),
    { congress: 119, bill_slug: 'hr-42' },
  );

  const mockSnapshot = {
    id: 'spicycongress',
    audience: 'public',
    catalog: {
      id: 'urn:spicycongress:catalog',
      datasets: [{ id: 'urn:spicycongress:dataset:bills', alias: 'legislative/bills' }],
      versions: [{ id: 'ver-bills-1', dataset: 'legislative/bills' }],
      releases: [{ id: 'rel-1', members: ['ver-bills-1'] }],
      extensions: {
        'urn:ddk:search:source-map': { 'legislative--bills': { dataset: 'legislative/bills', keyFields: ['congress', 'bill_slug'] } },
        'urn:ddk:catalog:assembly': {
          disclosedDefinitionPaths: {
            'legislative/bills': [[{ field: 'congress' }], [{ field: 'bill_slug' }], [{ field: 'chamber' }], [{ field: 'chamber' }, { each: true }]],
          },
        },
      },
    },
    definitions: {
      'legislative/bills': {
        properties: [
          { name: 'congress', logicalType: 'integer', primaryKey: true, primaryKeyPosition: 1 },
          { name: 'bill_slug', logicalType: 'string', primaryKey: true, primaryKeyPosition: 2 },
          { name: 'chamber', logicalType: 'array', items: { name: 'item', logicalType: 'string' } },
        ],
      },
    },
  } as unknown as CatalogSnapshot;

  const res = (await client.search(
    { query: 'clean water', dataset: 'legislative/bills' },
    { snapshot: mockSnapshot, audience: 'public' },
  )) as any;

  assert.equal(res.status, 'succeeded');
  assert.equal(res.configVersion, '2'.repeat(64));
  assert.deepEqual(seenRequests.map(({ url }) => new URL(url).pathname), [
    '/v1/catalogs', '/v1/search', '/v1/catalogs', '/v1/search',
  ]);
  const headers = seenRequests[0]!.init.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer super-secret-bearer-token-999');
  assert.equal(headers['cf-access-client-id'], 'cf-client-id-abc');
  assert.equal(headers['cf-access-client-secret'], 'cf-client-secret-xyz');
  assert.equal(seenRequests[0]!.init.redirect, 'manual');

  // Verify undisclosed snippet & facet are scrubbed while compound PK locator is decoded
  const hit = res.results[0];
  assert.equal(hit.snippet.redacted, true);
  assert.equal(hit.snippet.text, '');
  assert.deepEqual(hit.facets, { chamber: ['House'] });
  assert.deepEqual(hit.locator, {
    catalogId: 'spicycongress',
    dataset: 'legislative/bills',
    datasetId: 'urn:spicycongress:dataset:bills',
    primaryKey: { congress: 119, bill_slug: 'hr-42' },
    versionId: null,
  });

  // Verify Droplet outage produces 503 search_unavailable and scrubs secrets from error text
  const failingClient = new SereneDbSearchClient({
    baseUrl: 'https://serenedb.droplet.example.org',
    bearerToken: 'secret-tok-777',
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED secret-tok-777');
    },
  });
  await assert.rejects(
    () => failingClient.search({ query: 'test' }),
    (err: any) => {
      assert.ok(err instanceof SearchServiceError);
      assert.equal(err.code, 'search_unavailable');
      assert.equal(err.status, 503);
      assert.ok(!err.message.includes('secret-tok-777'));
      assert.ok(err.message.includes('[REDACTED]'));
      return true;
    },
  );
});

test('/api/search, /api/iceberg/v1/*, and MCP catalog_search work end-to-end via DI container', async () => {
  const bucket = new MockR2Bucket();
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  const lockDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.lock.json'), 'utf-8'));
  lockDoc.icebergSnapshots = [
    {
      tableName: 'stations',
      tableUuid: '018f1234-5678-7abc-8def-0123456789ab',
      metadataLocation: 'r2://ddk-catalog/watershed/iceberg/stations/metadata/00001.metadata.json',
      metadataSha256: 'a'.repeat(64),
      snapshotId: 9001,
      schemaId: 0,
      manifestList: 'r2://ddk-catalog/watershed/iceberg/stations/metadata/snap-9001.avro',
    },
  ];
  const lockBytes = new TextEncoder().encode(JSON.stringify(lockDoc));
  const lockSha = await sha256HexWeb(lockBytes);
  bucket.put('watershed/catalog.lock.json', lockBytes, '"lock-etag"', 'application/json');

  for (const name of ['catalog.ddk.json', 'catalog.report.json']) {
    const bytes = new Uint8Array(readFileSync(resolve(wsDir, name)));
    bucket.put(`watershed/${name}`, bytes, `"etag-${name}"`, 'application/json');
  }

  const container = createPlatformContainer({
    env: {
      DDK_R2_BUCKET: bucket,
      DDK_SERENEDB_URL: 'https://serenedb.droplet.example.org',
      DDK_CATALOG_REGISTRATIONS: JSON.stringify([
        { id: 'watershed', prefix: 'watershed', lockSha256: lockSha, searchSourceMap: { stations: 'stations' } },
      ]),
    },
    fetchImpl: async (input, init) => String(input).endsWith('/v1/catalogs')
      ? Response.json(wireMetadata({ configVersion: '9'.repeat(64), dateFields: [{ name: 'published', column: 'code' }] }))
      : new Response(
        JSON.stringify({
          configVersion: '9'.repeat(64),
          hasMore: false,
          request: JSON.parse(String(init?.body)),
          results: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });

  setTestPlatformContainer(container);
  try {
    const tablesRes = await icebergGet({
      params: { path: 'v1/namespaces/watershed/tables' },
      locals: {},
    } as any);
    assert.equal(tablesRes.status, 200);
    const tablesJson = await tablesRes.json();
    assert.deepEqual(tablesJson, {
      identifiers: [{ namespace: ['watershed'], name: 'stations' }],
    });

    const tableLoadRes = await icebergGet({
      params: { path: 'v1/namespaces/watershed/tables/stations' },
      locals: {},
    } as any);
    assert.equal(tableLoadRes.status, 200);
    const tableLoadJson = await tableLoadRes.json();
    assert.equal(tableLoadJson.metadata['current-snapshot-id'], 9001);
    assert.equal(tableLoadJson.metadata['table-uuid'], '018f1234-5678-7abc-8def-0123456789ab');

    const apiSearchRes = await searchPost({
      request: new Request('https://viewer.example.org/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ catalogId: 'watershed', query: 'river' }),
      }),
      locals: {},
    } as any);
    assert.equal(apiSearchRes.status, 200);
    const apiSearchJson = await apiSearchRes.json();
    assert.equal(apiSearchJson.status, 'succeeded');

    const rawUrl = 'https://viewer.example.org/api/search?catalogId=watershed&date_field=published&sort=recency&page=1&limit=5';
    const namedDate = await searchGet({ url: new URL(rawUrl), request: new Request(rawUrl), locals: {} } as any);
    assert.equal(namedDate.status, 200);
    assert.equal((await namedDate.json()).request.date_field, 'published');

    for (const [key, value] of [['page', '1'], ['page', true], ['page', 1.5], ['limit', '2'], ['limit', null]] as const) {
      const refused = await searchPost({
        request: new Request('https://viewer.example.org/api/search', {
          method: 'POST', body: JSON.stringify({ catalogId: 'watershed', [key]: value }),
        }), locals: {},
      } as any);
      assert.equal(refused.status, 400, `${key}=${value}`);
    }

    const toolsReply = (await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      {
        access: container.catalogService as any,
        store: container.catalogService,
        searchEngine: container.searchEngine,
      },
    )) as any;
    const toolNames = toolsReply.result.tools.map((t: any) => t.name);
    assert.ok(toolNames.includes('catalog_search'));
    assert.ok(toolNames.includes('catalog_facets'));
    const registration = (await container.catalogService.list()).catalogs[0]!;
    assert.ok(registration.catalogId);
    const canonicalSearch = await handleMcpRequest({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'catalog_search', arguments: { catalogId: registration.catalogId, query: 'river' } },
    }, {
      access: container.catalogService as any,
      store: {
        list: () => container.catalogService.list() as any,
        snapshot: (id) => {
          if (id === registration.catalogId) {
            throw Object.assign(new Error('Unknown catalog'), { code: 'unknown_catalog', status: 404 });
          }
          return container.catalogService.snapshot(id);
        },
      },
      searchEngine: container.searchEngine,
    }) as any;
    assert.equal(canonicalSearch.result.structuredContent.status, 'succeeded');
  } finally {
    setTestPlatformContainer(undefined);
  }
});

function testPython(): string {
  const candidates = [
    process.env.DDK_TEST_PYTHON,
    process.env.VIRTUAL_ENV ? join(process.env.VIRTUAL_ENV, 'bin', 'python') : undefined,
    resolve(VIEWER_ROOT, '../.venv/bin/python'),
    'python3',
  ].filter((v): v is string => Boolean(v));
  let pythonBin: string | undefined;
  for (const cand of candidates) {
    try {
      execFileSync(cand, ['-c', 'import pyarrow, pyarrow.parquet'], { stdio: 'ignore' });
      pythonBin = cand;
      break;
    } catch {}
  }
  assert.ok(pythonBin, 'PyArrow Python required for Parquet Edge tests');
  return pythonBin;
}

function buildMultiRowGroupInt64Parquet(rowCount = 30, rowGroupSize = 10, indexed = false): Uint8Array {
  const pythonBin = testPython();
  const tmpDir = mkdtempSync(join(tmpdir(), 'ddk-cf-parquet-'));
  try {
    const outPath = join(tmpDir, 'multi_int64.parquet');
    execFileSync(
      pythonBin,
      [
        '-c',
        `import sys, pyarrow as pa, pyarrow.parquet as pq
rows = int(sys.argv[2])
indexed = sys.argv[4] == "true"
tbl = pa.table({
  'big_id': pa.array([9007199254740993 + i for i in range(rows)], type=pa.int64()),
  'score': pa.array([i % 3 if indexed else 1000 - i for i in range(rows)], type=pa.int64()),
  'secret_note': pa.array([f'internal-{i}' for i in range(rows)], type=pa.string()),
})
pq.write_table(tbl, sys.argv[1], row_group_size=int(sys.argv[3]), write_page_index=indexed)`,
        outPath, String(rowCount), String(rowGroupSize), String(indexed),
      ],
      { stdio: 'pipe' },
    );
    return new Uint8Array(readFileSync(outPath));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('a sparse filter reads indexes for the page being served and keeps exact physical rows', async () => {
  const bucket = new MockR2Bucket();
  const key = 'sparse/groups.parquet';
  const bytes = buildMultiRowGroupInt64Parquet(20_000, 100, true);
  bucket.put(key, bytes, '"sparse"');
  const read = (offset: number, maxRequests: number) => queryRemoteParquetShards({
    shards: [{ url: 'r2://' + key, objectKey: key, byteSize: bytes.length }],
    objectStore: new CloudflareR2ObjectStore({ bucket }),
    columns: ['big_id', 'secret_note'],
    filters: [{ column: 'score', op: 'eq', value: 1 }],
    offset, limit: 4, maxRequests, deadline: Date.now() + 15_000,
  });
  const result = await read(31, 48);
  assert.equal(result.outcome, 'more', result.reason ?? 'Expected another page');
  assert.deepEqual(result.rows, [94, 97, 100, 103].map((i) => ({
    big_id: { $number: String(9007199254740993n + BigInt(i)) }, secret_note: 'internal-' + i,
  })));
  assert.equal(result.nextOffset, 35);

  // The last page must check every group, including groups with only one data page.
  const last = await read(6665, 256);
  assert.equal(last.outcome, 'complete', last.reason ?? 'Expected the final page');
  assert.deepEqual(last.rows.map((r) => r.secret_note), ['internal-19996', 'internal-19999']);
});

test('CloudflareEdgeCatalogService executes standard ReadRequest->ReadResult with BigInt exact encoding, disclosure, single-op getBytes, isolate reuse, and row-group skip + top-K sort', async () => {
  const parquetBytes = buildMultiRowGroupInt64Parquet();
  const parquetSha = await sha256HexWeb(parquetBytes);
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');

  const catalogDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.ddk.json'), 'utf8'));
  const reportDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.report.json'), 'utf8'));
  const lockDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.lock.json'), 'utf8'));

  catalogDoc.datasets[0].withheldColumns = ['secret_note'];
  catalogDoc.extensions['urn:ddk:catalog:assembly'].datasetDefinitions.observations.properties = [
    { name: 'big_id', logicalType: 'integer', physicalType: 'int64' },
    { name: 'score', logicalType: 'integer', physicalType: 'int64' },
    { name: 'secret_note', logicalType: 'string', physicalType: 'string' },
  ];
  catalogDoc.extensions['urn:ddk:catalog:assembly'].disclosedDefinitionPaths.observations =
    ['big_id', 'score'].map((field) => [{ field }]);
  catalogDoc.representations[0].mediaType = 'application/vnd.apache.parquet';
  catalogDoc.representations[0].location = 'r2://ddk-catalog/edge-parquet/data/multi_int64.parquet';
  lockDoc.files = lockDoc.files.map((entry: any) =>
    entry.identity === 'urn:ddk-viewer:fixture:watershed:observations:v1:json'
      ? {
          ...entry,
          path: 'data/multi_int64.parquet',
          sha256: parquetSha,
          sizeBytes: parquetBytes.byteLength,
        }
      : entry,
  );

  const catalogBytes = new TextEncoder().encode(JSON.stringify(catalogDoc));
  const catalogSha = await sha256HexWeb(catalogBytes);
  const reportBytes = new TextEncoder().encode(JSON.stringify(reportDoc));
  const reportSha = await sha256HexWeb(reportBytes);
  lockDoc.extensions['urn:ddk:catalog:output-set'] = lockDoc.extensions['urn:ddk:catalog:output-set'].map(
    (entry: any) =>
      entry.path === 'catalog.ddk.json'
        ? { ...entry, sha256: catalogSha }
        : entry.path === 'catalog.report.json'
          ? { ...entry, sha256: reportSha }
          : entry,
  );
  const lockBytes = new TextEncoder().encode(JSON.stringify(lockDoc));
  const lockSha = await sha256HexWeb(lockBytes);

  const bucket = new MockR2Bucket();
  bucket.put('edge-parquet/catalog.lock.json', lockBytes, '"etag-lock"', 'application/json');
  bucket.put('edge-parquet/catalog.ddk.json', catalogBytes, '"etag-cat"', 'application/json');
  bucket.put('edge-parquet/catalog.report.json', reportBytes, '"etag-rep"', 'application/json');
  bucket.put('edge-parquet/data/multi_int64.parquet', parquetBytes, '"etag-pq"', 'application/vnd.apache.parquet');

  const env = {
    DDK_R2_BUCKET: bucket,
    DDK_SERENEDB_URL: 'https://serenedb.droplet.example.org',
    DDK_CATALOG_REGISTRATIONS: JSON.stringify([
      { id: 'edge-parquet', prefix: 'edge-parquet', lockSha256: lockSha, catalogId: catalogDoc.id },
    ]),
  };

  // (c) Isolate container LRU reuse across resolveRequestContainer calls
  const c1 = await resolveRequestContainer({ runtime: { env } });
  const c2 = await resolveRequestContainer({ runtime: { env } });
  assert.equal(c1, c2);
  assert.equal(c1.provider, 'cloudflare');
  assert.equal((await c1.catalogService.list()).catalogs[0]?.catalogId, catalogDoc.id);
  const distinctBucket = new MockR2Bucket();
  const c3 = await resolveRequestContainer({ runtime: { env: { ...env, DDK_R2_BUCKET: distinctBucket } } });
  assert.notEqual(c3, c1);

  // (b) Single-op bucket.get inside getBytes (must NOT invoke bucket.head)
  const r2Store = new CloudflareR2ObjectStore({ bucket });
  bucket.headCalls.length = 0;
  const headerSlice = await r2Store.getBytes('edge-parquet/data/multi_int64.parquet', {
    offset: 0,
    length: 4,
    ifMatch: '"etag-pq"',
  });
  assert.equal(new TextDecoder().decode(headerSlice), 'PAR1');
  assert.equal(bucket.headCalls.length, 0);

  // (a) Standard ReadRequest -> ReadResult with INT64 BigInt exact encoding & disclosure enforcement
  const snapshot = await c1.catalogService.snapshot('edge-parquet');
  bucket.headCalls.length = 0;
  const readOut = (await c1.catalogService.read({
    catalogId: 'edge-parquet',
    catalogSha256: snapshot.identity.catalogSha256,
    datasetId: 'urn:ddk-viewer:fixture:watershed:dataset:observations',
    versionId: 'urn:ddk-viewer:fixture:watershed:observations:v1',
    representationId: 'urn:ddk-viewer:fixture:watershed:observations:v1:json',
    offset: 22,
    limit: 3,
  })) as any;

  assert.equal(readOut.status, 'ok');
  assert.equal(readOut.rows.length, 3);
  assert.equal(readOut.hasMore, true);
  assert.equal(bucket.headCalls.length, 1);
  const firstBigId = exactObjectField(readOut.rows[0], 'big_id');
  assert.deepEqual(firstBigId, { $number: '9007199254741015' });
  const colNames = new Set(exactObjectEntries(readOut.rows[0]).map(([k]) => k));
  assert.ok(!colNames.has('secret_note'));

  await assert.rejects(
    () =>
      c1.catalogService.read({
        catalogId: 'edge-parquet',
        catalogSha256: snapshot.identity.catalogSha256,
        datasetId: 'urn:ddk-viewer:fixture:watershed:dataset:observations',
        versionId: 'urn:ddk-viewer:fixture:watershed:observations:v1',
        representationId: 'urn:ddk-viewer:fixture:watershed:observations:v1:json',
        columns: ['secret_note'],
        limit: 1,
      }),
    (err: any) => err?.code === 'disclosure_refused' && err?.status === 403,
  );

  assert.equal(snapshot.capabilities.structuredRead, true);
  assert.equal((await c1.catalogService.list()).catalogs[0]?.catalogId, snapshot.catalog.id);
  const exactRead = {
    catalogId: snapshot.id,
    catalogSha256: snapshot.identity.catalogSha256,
    datasetId: 'urn:ddk-viewer:fixture:watershed:dataset:observations',
    versionId: 'urn:ddk-viewer:fixture:watershed:observations:v1',
    representationId: 'urn:ddk-viewer:fixture:watershed:observations:v1:json',
    limit: 1,
  };
  const eq = await c1.catalogService.read({
    ...exactRead,
    filter: { path: [{ field: 'big_id' }], equals: { $number: '9007199254741015' } },
  }) as ReadResult;
  assert.equal(eq.rows.length, 1);
  assert.deepEqual(exactObjectField(eq.rows[0]!, 'big_id'), { $number: '9007199254741015' });
  await assert.rejects(
    () => c1.catalogService.read({
      ...exactRead,
      filter: { path: [{ field: 'big_id' }, { each: true }], equals: 0 },
    }),
    { code: 'invalid_filter', status: 400 },
  );
  await assert.rejects(
    () => c1.catalogService.read({
      ...exactRead,
      filter: { path: [{ field: 'secret_note' }], equals: 'hidden' },
    }),
    { code: 'disclosure_refused', status: 403 },
  );
  await assert.rejects(
    () => c1.catalogService.read({
      ...exactRead,
      limit: 2, offset: 9_999, sort: [{ column: 'score', direction: 'asc' }],
    }),
    { code: 'offset_budget', status: 400 },
  );

  const sort = [{ column: 'score', direction: 'asc' }] as const;
  const sorted = await c1.catalogService.read({ ...exactRead, sort: [...sort] }) as ReadResult;
  const cursorData = JSON.parse(Buffer.from(sorted.nextCursor!, 'base64url').toString('utf8'));
  const outOfBudget = Buffer.from(JSON.stringify({ ...cursorData, o: 10_000 })).toString('base64url');
  await assert.rejects(
    () => c1.catalogService.read({ ...exactRead, sort: [...sort], cursor: outOfBudget }),
    { code: 'offset_budget', status: 400 },
  );
  await assert.rejects(
    () => c1.catalogService.read({
      ...exactRead, sort: [...sort], cursor: sorted.nextCursor,
      filter: { path: [{ field: 'score' }], equals: 972 },
    }),
    { code: 'cursor_mismatch', status: 409 },
  );

  // (d) queryRemoteParquetShards row-group offset skipping and bounded top-K sort
  const shardSpec = [
    {
      url: 'r2://edge-parquet/data/multi_int64.parquet',
      objectKey: 'edge-parquet/data/multi_int64.parquet',
      sha256: parquetSha,
      byteSize: parquetBytes.byteLength,
    },
  ];
  const skipped = await queryRemoteParquetShards({
    shards: shardSpec,
    objectStore: r2Store,
    columns: ['big_id', 'score'],
    offset: 22,
    limit: 3,
    deadline: Date.now() + 15_000,
  });
  assert.ok(skipped.telemetry.rowGroupsPruned >= 2, `Expected >=2 pruned row groups, got ${skipped.telemetry.rowGroupsPruned}`);
  assert.equal(skipped.telemetry.rowGroupsScanned, 1);
  assert.equal(skipped.hasMore, true);
  assert.deepEqual(exactObjectField(skipped.rows[0], 'big_id'), { $number: '9007199254741015' });

  const sortedTopK = await queryRemoteParquetShards({
    shards: shardSpec,
    objectStore: r2Store,
    columns: ['big_id', 'score'],
    sort: [{ column: 'score', direction: 'asc' }],
    offset: 1,
    limit: 2,
    deadline: Date.now() + 15_000,
  });
  assert.equal(sortedTopK.rows.length, 2);
  assert.equal(sortedTopK.hasMore, true);
  assert.deepEqual(exactObjectField(sortedTopK.rows[0], 'score'), { $number: '972' });
  assert.deepEqual(exactObjectField(sortedTopK.rows[1], 'score'), { $number: '973' });

  // MCP tool schema parity between Python src/ddk/schemas/mcp-tools.schema.json and Viewer /api/mcp
  const sharedSchema = JSON.parse(
    readFileSync(resolve(VIEWER_ROOT, '../src/ddk/schemas/mcp-tools.schema.json'), 'utf8'),
  );
  const expectedNames = [...sharedSchema.core, ...sharedSchema.search].map((t: any) => t.name);
  const viewerToolsReply = (await handleMcpRequest(
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    {
      access: c1.catalogService as any,
      store: c1.catalogService,
      searchEngine: c1.searchEngine,
    },
  )) as any;
  const viewerTools: any[] = viewerToolsReply.result.tools;
  assert.deepEqual(
    viewerTools.map((t) => t.name),
    expectedNames,
  );
  const viewerByName = new Map(viewerTools.map((t) => [t.name, t]));
  for (const spec of [...sharedSchema.core, ...sharedSchema.search]) {
    const vt = viewerByName.get(spec.name);
    assert.ok(vt, `Missing Viewer MCP tool ${spec.name}`);
    assert.deepEqual(
      Object.keys(vt.inputSchema.properties).sort(),
      Object.keys(spec.inputSchema.properties).sort(),
      `Property mismatch on MCP tool ${spec.name}`,
    );
  }
  assert.deepEqual(viewerByName.get('catalog_read').inputSchema.properties.pointLookup, sharedSchema.core[1].inputSchema.properties.pointLookup);
  assert.deepEqual(viewerByName.get('catalog_row_action').inputSchema.properties.action, sharedSchema.core[3].inputSchema.properties.action);
  assert.equal(viewerByName.get('catalog_search').inputSchema.properties.limit.maximum, 50);
  assert.equal(sharedSchema.search[0].inputSchema.properties.limit.maximum, 50);
  assert.equal(viewerByName.get('catalog_facets').inputSchema.properties.limit.maximum, 50);
  assert.equal(sharedSchema.search[1].inputSchema.properties.limit.maximum, 50);
  assert.equal(viewerByName.get('catalog_search').inputSchema.required, undefined);
  assert.deepEqual(viewerByName.get('catalog_facets').inputSchema.required, ['catalogId']);

  for (const spec of sharedSchema.search) {
    const viewer = viewerByName.get(spec.name).inputSchema;
    assert.equal(spec.inputSchema.required?.includes('catalogId') ?? false, false);
    const withoutDescription = (properties: Record<string, any>) =>
      Object.fromEntries(Object.entries(properties).map(([key, { description: _description, ...shape }]) => [key, shape]));
    assert.deepEqual(withoutDescription(viewer.properties), withoutDescription(spec.inputSchema.properties));
    assert.match(viewer.properties.catalogId.description, /registration ID or canonical/);
    assert.match(spec.inputSchema.properties.catalogId.description, /Omit it/);
  }

  // /api/catalogs/[id]?compact=1 and X-DDK-Compact: 1 defer report.checks while default /api/catalogs/[id] preserves them
  setTestPlatformContainer(c1);
  try {
    const compactRes = await catalogByIdGet({
      params: { id: 'edge-parquet' },
      url: new URL('https://viewer.example.org/api/catalogs/edge-parquet?compact=1'),
      locals: {},
    } as any);
    assert.equal(compactRes.status, 200);
    const compactJson = await compactRes.json();
    assert.deepEqual(compactJson.report.checks, []);
    assert.equal(compactJson.report.checksDeferred, true);
    assert.ok(compactJson.report.checkCount > 0);

    const headerCompactRes = await catalogByIdGet({
      params: { id: 'edge-parquet' },
      url: new URL('https://viewer.example.org/api/catalogs/edge-parquet'),
      request: new Request('https://viewer.example.org/api/catalogs/edge-parquet', {
        headers: { 'X-DDK-Compact': '1' },
      }),
      locals: {},
    } as any);
    assert.equal(headerCompactRes.status, 200);
    const headerCompactJson = await headerCompactRes.json();
    assert.deepEqual(headerCompactJson.report.checks, []);
    assert.equal(headerCompactJson.report.checksDeferred, true);
    assert.equal(headerCompactJson.report.checkCount, compactJson.report.checkCount);

    const fullRes = await catalogByIdGet({
      params: { id: 'edge-parquet' },
      url: new URL('https://viewer.example.org/api/catalogs/edge-parquet'),
      locals: {},
    } as any);
    assert.equal(fullRes.status, 200);
    const fullJson = await fullRes.json();
    assert.equal(fullJson.report.checks.length, compactJson.report.checkCount);
    assert.equal(fullJson.report.checksDeferred, undefined);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('Wave 1 & 2 search/facets hardening, identity PK decode, and MCP catalog_ontology', async () => {
  const bucket = new MockR2Bucket();
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  const lockBytes = new Uint8Array(readFileSync(resolve(wsDir, 'catalog.lock.json')));
  const lockSha = await sha256HexWeb(lockBytes);
  const rawCatalog = JSON.parse(readFileSync(resolve(wsDir, 'catalog.ddk.json'), 'utf-8'));

  // This scoped fixture establishes the native key and date column explicitly.
  const strippedCatalog = structuredClone(rawCatalog);
  const asmExt = strippedCatalog.extensions['urn:ddk:catalog:assembly'];
  asmExt.datasetDefinitions.stations.customProperties = [{ vendor: 'ddk', property: 'rowIdentity', value: ['code'] }];
  asmExt.datasetDefinitions.stations.properties.push({ name: 'published_on', logicalType: 'date' },
    { name: 'station_codes', logicalType: 'array', items: { name: 'item', logicalType: 'string' } });
  asmExt.disclosedDefinitionPaths = {
    stations: (asmExt.datasetDefinitions.stations.properties ?? []).map((p: any) => [{ field: p.name }]),
  };
  asmExt.disclosedDefinitionPaths.stations.push([{ field: 'station_codes' }, { each: true }]);
  strippedCatalog.concepts = [
    {
      concept: 'urn:ddk:test:concept:station-id',
      definition: 'Station identifier',
      conceptKind: 'identifier',
      fields: [{ dataset: 'stations', path: [{ field: 'code' }] }],
    },
  ];
  // Build fresh lock/report pins matching stripped catalog bytes
  const catBytes = new TextEncoder().encode(JSON.stringify(strippedCatalog));
  const catSha = await sha256HexWeb(catBytes);
  const repBytes = new Uint8Array(readFileSync(resolve(wsDir, 'catalog.report.json')));
  const repSha = await sha256HexWeb(repBytes);
  const customLock = JSON.parse(readFileSync(resolve(wsDir, 'catalog.lock.json'), 'utf-8'));
  const outputManifest = customLock.extensions['urn:ddk:catalog:output-set'];
  for (const row of outputManifest) {
    if (row.path === 'catalog.ddk.json') row.sha256 = catSha;
    if (row.path === 'catalog.report.json') row.sha256 = repSha;
  }
  const customLockBytes = new TextEncoder().encode(JSON.stringify(customLock));
  const customLockSha = await sha256HexWeb(customLockBytes);

  for (const prefix of ['ct', 'sg']) {
    bucket.put(`${prefix}/catalog.lock.json`, prefix === 'ct' ? customLockBytes : lockBytes, `"etag-l-${prefix}"`, 'application/json');
    bucket.put(`${prefix}/catalog.ddk.json`, prefix === 'ct' ? catBytes : new Uint8Array(readFileSync(resolve(wsDir, 'catalog.ddk.json'))), `"etag-c-${prefix}"`, 'application/json');
    bucket.put(`${prefix}/catalog.report.json`, repBytes, `"etag-r-${prefix}"`, 'application/json');
  }

  let facetCalls = 0;
  let capturedSearchWire: any;
  let capturedFacetWire: any;
  let simulateFacet409Once = true;

  const container = createPlatformContainer({
    env: {
      DDK_R2_BUCKET: bucket,
      DDK_SERENEDB_URL: 'https://serenedb.droplet.example.org',
      DDK_CATALOG_REGISTRATIONS: JSON.stringify([
        {
          id: 'congressional-tech',
          prefix: 'ct',
          lockSha256: customLockSha,
          searchSourceMap: { 'archive-documents': { dataset: 'stations', keyFields: ['code'], allowSnippetFields: ['station_name'] } },
        },
        {
          id: 'spicygov',
          prefix: 'sg',
          lockSha256: lockSha,
        },
      ]),
    },
    fetchImpl: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/v1/catalogs')) {
        return new Response(
          JSON.stringify(wireMetadata({
            configVersion: simulateFacet409Once ? '3'.repeat(64) : '4'.repeat(64),
            filterFields: [
              { name: 'code', column: 'station_codes', requiresPrefix: false, label: 'Station Code' },
              { name: 'name', column: 'name', requiresPrefix: true, label: 'Name' },
            ],
            dateFields: [{ name: 'publication_date', column: 'published_on' }],
            preparedFields: { date_default: 'publication_date' },
            facetLabels: { code: { 'st-42': 'Station Forty-Two' } },
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/search')) {
        capturedSearchWire = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            configVersion: capturedSearchWire.configVersion,
            hasMore: false,
            request: capturedSearchWire,
            results: [
              {
                source_id: 'archive-documents',
                member_key: 'st-42',
                title: 'Station 42',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/facets')) {
        facetCalls++;
        capturedFacetWire = JSON.parse(String(init?.body ?? '{}'));
        if (simulateFacet409Once) {
          simulateFacet409Once = false;
          return new Response(JSON.stringify({ error: 'configVersion mismatch' }), { status: 409 });
        }
        return new Response(
          JSON.stringify({
            field: capturedFacetWire.field,
            request: capturedFacetWire.request,
            values: [{ value: 'st-42', count: 7 }],
            missingCount: 1,
            hasMore: false,
            configVersion: simulateFacet409Once ? '3'.repeat(64) : '4'.repeat(64),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  setTestPlatformContainer(container);
  try {
    const ctSnap = await container.catalogService.snapshot('congressional-tech');
    const sgSnap = await container.catalogService.snapshot('spicygov');
    assert.equal(ctSnap.capabilities.search, true);
    assert.equal(sgSnap.capabilities.search, false);

    // Unscoped /api/search requests must be refused with 400 invalid_search_request
    const missingCatSearch = await searchPost({
      request: new Request('https://viewer.example.org/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'river' }),
      }),
      locals: {},
    } as any);
    assert.equal(missingCatSearch.status, 400);
    assert.equal(((await missingCatSearch.json()) as any).error.code, 'invalid_search_request');

    const missingCatRecordGet = await searchGet({
      url: new URL('https://viewer.example.org/api/search?record=archive-documents:st-42'),
      request: new Request('https://viewer.example.org/api/search?record=archive-documents:st-42'),
      locals: {},
    } as any);
    assert.equal(missingCatRecordGet.status, 400);

    // Unindexed catalog refuses both /api/search and /api/facets with 400 search_not_indexed
    const unindexedSearch = await searchPost({
      request: new Request('https://viewer.example.org/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ catalogId: 'spicygov', query: 'river' }),
      }),
      locals: {},
    } as any);
    assert.equal(unindexedSearch.status, 400);
    assert.equal(((await unindexedSearch.json()) as any).error.code, 'search_not_indexed');

    const unindexedFacets = await facetsPost({
      request: new Request('https://viewer.example.org/api/facets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ catalogId: 'spicygov', query: 'river' }),
      }),
      locals: {},
    } as any);
    assert.equal(unindexedFacets.status, 400);
    assert.equal(((await unindexedFacets.json()) as any).error.code, 'search_not_indexed');

    for (const sort of [['newest'], 1, {}, false, 'unknown', '']) {
      const response = await searchPost({
        request: new Request('https://viewer.example.org/api/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ catalogId: 'congressional-tech', dataset: 'stations', sort }),
        }),
        locals: {},
      } as any);
      assert.equal(response.status, 400);
      assert.equal((await response.json() as any).error.code, 'invalid_search_request');
    }

    // Dataset-scoped search moves source_id to top level, normalizes sort='newest' -> 'recency', and decodes the declared row identity
    const okSearch = await searchPost({
      request: new Request('https://viewer.example.org/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ catalogId: 'congressional-tech', dataset: 'stations', query: '42', sort: 'newest' }),
      }),
      locals: {},
    } as any);
    assert.equal(okSearch.status, 200);
    assert.equal(capturedSearchWire.source_id, 'archive-documents');
    assert.equal(capturedSearchWire.filters?.source_id, undefined);
    assert.equal(capturedSearchWire.sort, 'recency');
    const okSearchJson = (await okSearch.json()) as any;
    assert.deepEqual(okSearchJson.results[0].locator.primaryKey, { code: 'st-42' });

    // Multi-field facet fan-out strips hybrid/sort/limit/page/configVersion from inner request and retries once on 409
    const okFacets = await facetsPost({
      request: new Request('https://viewer.example.org/api/facets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          catalogId: 'congressional-tech',
          dataset: 'stations',
          query: '42',
          sort: 'relevance',
          limit: 80,
          page: 2,
          hybrid: { model: 'bge', exact: true },
        }),
      }),
      locals: {},
    } as any);
    assert.equal(okFacets.status, 200);
    assert.equal(facetCalls, 2); // 1 failed with 409 + 1 retry
    assert.equal(capturedFacetWire.field, 'code');
    assert.equal(capturedFacetWire.limit, 50);
    assert.equal(capturedFacetWire.request.source_id, 'archive-documents');
    assert.equal(capturedFacetWire.request.hybrid, undefined);
    assert.equal(capturedFacetWire.request.sort, undefined);
    assert.equal(capturedFacetWire.request.limit, undefined);
    assert.equal(capturedFacetWire.request.page, undefined);
    assert.equal(capturedFacetWire.request.filters.source_id, undefined);
    const okFacetsJson = (await okFacets.json()) as any;
    assert.equal(okFacetsJson.facets.code[0].value, 'st-42');
    assert.equal(okFacetsJson.facetLabels.code['st-42'], 'Station Forty-Two');

    // Explicit withheld field request makes zero upstream SereneDB calls
    const beforeCalls = facetCalls;
    const withheldFacet = await facetsPost({
      request: new Request('https://viewer.example.org/api/facets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ catalogId: 'congressional-tech', dataset: 'stations', field: 'secret_internal_col' }),
      }),
      locals: {},
    } as any);
    assert.equal(withheldFacet.status, 400);
    assert.equal((await withheldFacet.json()).error.code, 'invalid_search_request');
    assert.equal(facetCalls, beforeCalls);

    // MCP catalog_ontology returns merged concepts across registered catalogs, and unscoped catalog_search refuses
    const ontReply = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'catalog_ontology', arguments: { catalogId: 'congressional-tech' } },
      },
      {
        access: container.catalogService as any,
        store: container.catalogService,
        searchEngine: container.searchEngine,
      },
    )) as any;
    assert.equal(ontReply.result.structuredContent.status, 'ok');
    assert.equal(ontReply.result.structuredContent.concepts.length, 1);

    const badMcpSearch = (await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'catalog_search', arguments: { query: '42' } },
      },
      {
        access: container.catalogService as any,
        store: container.catalogService,
        searchEngine: container.searchEngine,
      },
    )) as any;
    assert.equal(badMcpSearch.result.structuredContent.error.code, 'invalid_search_request');

    // Catalog-wide facets on single-mapped catalog auto-scope to that source & strip disallowed backing columns
    const catWideFacets = await facetsPost({
      request: new Request('https://viewer.example.org/api/facets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ catalogId: 'congressional-tech', query: '42' }),
      }),
      locals: {},
    } as any);
    assert.equal(catWideFacets.status, 200);
    assert.equal(capturedFacetWire.request.source_id, 'archive-documents');

    // GET /api/search?catalogs=1 requires catalogId & returns only scoped disclosed metadata
    const metaMissingCat = await searchGet({
      url: new URL('https://viewer.example.org/api/search?catalogs=1'),
      request: new Request('https://viewer.example.org/api/search?catalogs=1'),
      locals: {},
    } as any);
    assert.equal(metaMissingCat.status, 400);
    const metaScoped = await searchGet({
      url: new URL('https://viewer.example.org/api/search?catalogs=1&catalogId=congressional-tech'),
      request: new Request('https://viewer.example.org/api/search?catalogs=1&catalogId=congressional-tech'),
      locals: {},
    } as any);
    assert.equal(metaScoped.status, 200);
    const metaJson = (await metaScoped.json()) as any;
    assert.equal(metaJson.catalogId, 'congressional-tech');
    assert.equal(metaJson.records, undefined);
    assert.equal(metaJson.preparedFields, undefined);
  } finally {
    setTestPlatformContainer(undefined);
  }
});

test('SereneDB disclosure blocks withheld backing columns, redacts passage_url, restarts multi-batch facets on drift, and preserves local unrestricted scope', async () => {
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  const rawCatalog = JSON.parse(readFileSync(resolve(wsDir, 'catalog.ddk.json'), 'utf-8'));
  const pubCatalog = structuredClone(rawCatalog);
  const asm = pubCatalog.extensions['urn:ddk:catalog:assembly'];
  pubCatalog.audience = 'public';
  pubCatalog.extensions['urn:ddk:search:source-map'] = { stations: 'stations' };
  asm.datasetDefinitions.stations.properties = [
    { name: 'code', logicalType: 'string' },
    { name: 'station_name', logicalType: 'string' },
    { name: 'elevation_m', logicalType: 'number' },
    { name: 'established_on', logicalType: 'date' },
  ];
  asm.disclosedDefinitionPaths = {
    stations: ['code', 'station_name'].flatMap((field) => [[{ field }], [{ field }, { each: true }]]),
  };
  const pubSnapshot: CatalogSnapshot = {
    id: 'test-pub',
    catalogId: pubCatalog.id,
    title: 'Public Test',
    description: 'test',
    mode: 'application',
    audience: 'public',
    catalog: pubCatalog,
    definitions: asm.datasetDefinitions,
    report: { decision: 'passed', checks: [], operationalErrors: [], metadata: {} } as any,
    lock: { specVersion: '0.1', catalogOptions: { audience: 'public' } } as any,
    identity: { catalogSha256: 'a'.repeat(64), reportSha256: 'b'.repeat(64), lockSha256: 'c'.repeat(64) },
    capabilities: { read: true, query: false, sql: false, search: true },
  };
  const multiCatalog = structuredClone(pubCatalog);
  multiCatalog.datasets.push({
    ...multiCatalog.datasets[0],
    id: 'urn:test:ds:second',
    alias: 'second',
    title: 'Second',
  });
  multiCatalog.extensions['urn:ddk:search:source-map'] = {
    src_a: 'stations',
    src_b: 'second',
  };
  const multiSnap: CatalogSnapshot = { ...pubSnapshot, id: 'multi-pub', catalog: multiCatalog };

  const facetCalls: any[] = [];
  let driftOnce = true;
  const client = new SereneDbSearchClient({
    baseUrl: 'https://serenedb.test.example.org',
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/catalogs')) {
        return new Response(
          JSON.stringify(wireMetadata({
            configVersion: driftOnce ? '1'.repeat(64) : '2'.repeat(64),
            records: { secret_src: 999 },
            preparedFields: { secret: true },
            filterFields: [
              { name: 'code', column: 'code', requiresPrefix: false },
              { name: 'station_name', column: 'station_name', requiresPrefix: false },
              { name: 'alias_secret', column: 'elevation_m', requiresPrefix: false },
              { name: 'f3', column: 'code', requiresPrefix: false },
              { name: 'f4', column: 'code', requiresPrefix: false },
              { name: 'f5', column: 'code', requiresPrefix: false },
              { name: 'f6', column: 'code', requiresPrefix: false },
            ],
            dateFields: [{ name: 'hidden_dt', column: 'established_on' }],
            facetLabels: { code: { A1: 'Alpha', SECRET_UNUSED: 'DoNotLeak' } },
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/facets')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (Array.isArray(body.fields)) {
          return new Response(
            JSON.stringify({ error: 'field is required' }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        facetCalls.push(body);
        if (body.field === 'f6' && driftOnce) {
          driftOnce = false;
          return new Response(
            JSON.stringify({ field: 'f6', values: [], missingCount: 0, configVersion: '2'.repeat(64) }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.field === 'station_name') {
          return new Response(
            JSON.stringify({
              field: 'station_name',
              request: body.request,
              values: [],
              missingCount: null,
              countsUnavailable: true,
              hasMore: false,
              configVersion: body.configVersion,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            field: body.field,
            request: body.request,
            values: [{ value: 'A1', count: 3 }],
            missingCount: 0,
            hasMore: false,
            configVersion: body.configVersion,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/search')) {
        return new Response(
          JSON.stringify({
            configVersion: '2'.repeat(64),
            hasMore: false,
            request: JSON.parse(String(init?.body)),
            results: [
              {
                id: 'stations:A1',
                source_id: 'stations',
                member_key: 'A1',
                title: 'Alpha Station',
                passage_url: '/passage?q=secret_text',
                page_url: '/page?q=secret_text',
                snippet: { field: 'secret_notes', text: 'sensitive', highlights: [] },
                facets: { code: ['A1'], secret_notes: ['hidden'] },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.startsWith('https://serenedb.test.example.org/v1/record')) {
        return new Response(
          JSON.stringify({
            id: 'stations:A1',
            source_id: 'stations',
            member_key: 'A1',
            values: { code: 'A1', secret_notes: 'hidden' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  // Load metadata first, then enforce withheld backing column & date_field BEFORE upstream calls
  await client.catalogs();
  await assert.rejects(
    () => client.facets({ filters: { alias_secret: ['x'] }, dataset: 'stations' }, { snapshot: pubSnapshot }),
    (e: any) => e instanceof SearchServiceError && e.status === 400,
  );
  await assert.rejects(
    () => client.search({ missing_filters: ['alias_secret'], dataset: 'stations' }, { snapshot: pubSnapshot }),
    (e: any) => e instanceof SearchServiceError && e.status === 400,
  );
  await assert.rejects(
    () => client.search({ date_field: 'hidden_dt', dataset: 'stations' }, { snapshot: pubSnapshot }),
    (e: any) => e instanceof SearchServiceError && e.status === 400,
  );
  assert.equal(facetCalls.length, 0);

  // Multi-source catalog refuses catalog-wide facets without dataset selection
  await assert.rejects(
    () => client.facets({ query: 'alpha' }, { snapshot: multiSnap }),
    (e: any) => e instanceof SearchServiceError && e.status === 400,
  );

  // Mid-run configVersion drift restarts ALL batches from batch 0; countsUnavailable preserves null; labels scoped
  const facetRes = (await client.facets({ dataset: 'stations' }, { snapshot: pubSnapshot })) as any;
  assert.equal(facetRes.facets.alias_secret, undefined);
  assert.equal(facetRes.missingCounts.station_name, null);
  assert.equal(facetRes.countsUnavailableByField.station_name, true);
  assert.deepEqual(facetRes.facetLabels.code, { A1: 'Alpha' });
  assert.ok(facetCalls.filter((c) => c.field === 'code').length >= 2);
  assert.equal(facetRes.configVersion, '2'.repeat(64));

  // Redacted snippet strips passage_url and page_url
  const searchRes = (await client.search({ dataset: 'stations', query: 'alpha' }, { snapshot: pubSnapshot })) as any;
  assert.equal(searchRes.results[0].snippet.redacted, true);
  assert.equal(searchRes.results[0].passage_url, undefined);
  assert.equal(searchRes.results[0].page_url, undefined);

  // Local/unrestricted catalog keeps full values without empty-set redaction
  const localSnapshot: CatalogSnapshot = {
    ...pubSnapshot,
    audience: 'local',
    catalog: structuredClone(rawCatalog),
  };
  delete (localSnapshot.catalog.extensions as any)['urn:ddk:catalog:assembly'].disclosedDefinitionPaths;
  const localRec = (await client.record('stations:A1', { snapshot: localSnapshot, audience: 'local' })) as any;
  assert.equal(localRec.values.secret_notes, 'hidden');
});

test('CloudflareEdgeCatalogService refuses local catalogs in public mode and supports bound nextCursor reads', async () => {
  const bucket = new MockR2Bucket();
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  const lockDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.lock.json'), 'utf-8'));
  const catDoc = JSON.parse(readFileSync(resolve(wsDir, 'catalog.ddk.json'), 'utf-8'));
  const repBytes = new Uint8Array(readFileSync(resolve(wsDir, 'catalog.report.json')));
  const localCat = structuredClone(catDoc);
  localCat.audience = 'local';
  const localLock = structuredClone(lockDoc);
  localLock.catalogOptions = { ...(localLock.catalogOptions ?? {}), audience: 'local' };
  const localCatBytes = new TextEncoder().encode(JSON.stringify(localCat));
  const localCatSha = await sha256HexWeb(localCatBytes);
  for (const row of localLock.extensions['urn:ddk:catalog:output-set']) {
    if (row.path === 'catalog.ddk.json') row.sha256 = localCatSha;
  }
  const localLockBytes = new TextEncoder().encode(JSON.stringify(localLock));
  const localLockSha = await sha256HexWeb(localLockBytes);
  bucket.put('loc/catalog.lock.json', localLockBytes, '"etag-l"', 'application/json');
  bucket.put('loc/catalog.ddk.json', localCatBytes, '"etag-c"', 'application/json');
  bucket.put('loc/catalog.report.json', repBytes, '"etag-r"', 'application/json');

  const membersBytes = new Uint8Array(readFileSync(resolve(VIEWER_ROOT, 'fixtures/congress-data/members.parquet')));
  const membersSha = await sha256HexWeb(membersBytes);
  const pubCat = structuredClone(catDoc);
  const pubLock = structuredClone(lockDoc);
  const pubRepSha = await sha256HexWeb(repBytes);
  pubCat.extensions['urn:ddk:catalog:assembly'].datasetDefinitions.observations.properties = [
    { name: 'bioguide_id', logicalType: 'string', physicalType: 'VARCHAR' },
    { name: 'name', logicalType: 'string', physicalType: 'VARCHAR' },
  ];
  pubCat.extensions['urn:ddk:catalog:assembly'].disclosedDefinitionPaths.observations =
    ['bioguide_id', 'name'].map((field) => [{ field }]);
  pubCat.representations[0].mediaType = 'application/vnd.apache.parquet';
  pubCat.representations[0].location = 'r2://ddk-catalog/pub/data/members.parquet';
  pubLock.files = pubLock.files.map((entry: any) =>
    entry.identity === pubCat.representations[0].id
      ? { ...entry, path: 'data/members.parquet', sha256: membersSha, sizeBytes: membersBytes.byteLength }
      : entry,
  );
  const pubCatBytes = new TextEncoder().encode(JSON.stringify(pubCat));
  const pubCatSha = await sha256HexWeb(pubCatBytes);
  pubLock.extensions['urn:ddk:catalog:output-set'] = pubLock.extensions['urn:ddk:catalog:output-set'].map(
    (entry: any) =>
      entry.path === 'catalog.ddk.json'
        ? { ...entry, sha256: pubCatSha }
        : entry.path === 'catalog.report.json'
          ? { ...entry, sha256: pubRepSha }
          : entry,
  );
  const pubLockBytes = new TextEncoder().encode(JSON.stringify(pubLock));
  const pubLockSha = await sha256HexWeb(pubLockBytes);
  bucket.put('pub/catalog.lock.json', pubLockBytes, '"etag-pub-l"', 'application/json');
  bucket.put('pub/catalog.ddk.json', pubCatBytes, '"etag-pub-c"', 'application/json');
  bucket.put('pub/catalog.report.json', repBytes, '"etag-pub-r"', 'application/json');
  bucket.put('pub/data/members.parquet', membersBytes, '"etag-m"', 'application/vnd.apache.parquet');

  const container = createPlatformContainer({
    env: {
      DDK_R2_BUCKET: bucket,
      DDK_AUDIENCE: 'public',
      DDK_CATALOG_REGISTRATIONS: JSON.stringify([
        { id: 'loc-cat', prefix: 'loc', audience: 'local', lockSha256: localLockSha },
        { id: 'pub-cat', prefix: 'pub', audience: 'public', lockSha256: pubLockSha },
      ]),
    },
  });

  const listed = await container.catalogService.list();
  assert.deepEqual(
    listed.catalogs.map((c: any) => c.id),
    ['pub-cat'],
  );
  await assert.rejects(
    () => container.catalogService.snapshot('loc-cat'),
    (err: any) => err instanceof EdgeViewerError && err.code === 'audience_refused' && err.status === 403,
  );

  // Worker read() emits bound nextCursor when hasMore=true and rejects cursor scope mismatch
  const pubSnap = await container.catalogService.snapshot('pub-cat');
  const obsVer = pubSnap.catalog.versions.find((v) => v.dataset === 'observations')!;
  const obsRep = pubSnap.catalog.representations.find((r) => r.version === obsVer.id)!;
  const obsDs = pubSnap.catalog.datasets.find((d) => d.alias === 'observations')!;
  const page1 = (await container.catalogService.read({
    catalogId: 'pub-cat',
    catalogSha256: pubSnap.identity.catalogSha256,
    datasetId: obsDs.id,
    versionId: obsVer.id,
    representationId: obsRep.id,
    limit: 1,
    offset: 0,
  })) as any;
  assert.equal(page1.hasMore, true);
  assert.equal(typeof page1.nextCursor, 'string');
  const page2 = (await container.catalogService.read({
    catalogId: 'pub-cat',
    catalogSha256: pubSnap.identity.catalogSha256,
    datasetId: obsDs.id,
    versionId: obsVer.id,
    representationId: obsRep.id,
    limit: 1,
    cursor: page1.nextCursor,
  })) as any;
  assert.equal(page2.rows.length, 1);
  assert.deepEqual(page2.rowPositions, [1]);

  await assert.rejects(
    () =>
      container.catalogService.read({
        catalogId: 'pub-cat',
        catalogSha256: pubSnap.identity.catalogSha256,
        datasetId: obsDs.id,
        versionId: obsVer.id,
        representationId: obsRep.id,
        limit: 2,
        cursor: page1.nextCursor,
      }),
    (err: any) => err instanceof EdgeViewerError && err.code === 'cursor_mismatch' && err.status === 409,
  );
});

function roundThreeSearchSnapshot(): CatalogSnapshot {
  const path = (field: string) => [{ field }];
  return {
    id: 'search-review',
    audience: 'public',
    catalog: {
      id: 'urn:search:review',
      datasets: [{ alias: 'docs', id: 'urn:search:docs' }, { alias: 'other', id: 'urn:search:other' }],
      versions: [{ id: 'v1', dataset: 'docs' }, { id: 'v2', dataset: 'docs' }],
      releases: [{ id: 'r1', members: ['v1'] }, { id: 'r2', members: ['v2'] }],
      selections: [{ authority: 'publisher', purpose: 'one', release: 'r1' },
        { authority: 'publisher', purpose: 'two', release: 'r2' }],
      extensions: {
        'urn:ddk:search:source-map': {
          primary: { dataset: 'docs', allowSnippetFields: ['body'] },
          sibling: 'docs',
        },
        'urn:ddk:catalog:assembly': {
          disclosedDefinitionPaths: {
            docs: [
              ...['part', 'label', 'shown_date', 'place', 'hidden_alias'].map(path),
              ...['place', 'hidden_alias'].map((field) => [{ field }, { each: true }]),
              [{ field: 'data' }, { field: 'public' }],
              [{ field: 'items' }, { each: true }, { field: 'public' }],
            ],
          },
        },
      },
    },
    definitions: {
      docs: {
        properties: [
          { name: 'part', logicalType: 'string', primaryKey: true, primaryKeyPosition: 1 },
          { name: 'withheld_part', primaryKey: true, primaryKeyPosition: 2 },
          ...['label', 'shown_date'].map((name) => ({ name, logicalType: 'string' })),
          ...['place', 'hidden_alias'].map((name) => ({ name, logicalType: 'array', items: { name: 'item', logicalType: 'string' } })),
          { name: 'data' }, { name: 'items' },
        ],
      },
    },
  } as unknown as CatalogSnapshot;
}

test('public SereneDB hits and records disclose mapped roles, exact nested paths and whole keys', async () => {
  const snapshot = roundThreeSearchSnapshot();
  const values = {
    part: 'P', withheld_part: 'S',
    data: { public: 'leaf', private: 'hidden' },
    items: [{ public: 'element', private: 'hidden' }],
  };
  const raw = {
    source_id: 'primary', id: 'primary:P:S', member_key: 'P:S', title: 'Label', url: '/private', source_url: '/private',
    publication_date: 'private date', record: values,
  };
  const calls: string[] = [];
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname === '/v1/catalogs') return Response.json(wireMetadata({
        configVersion: 'a'.repeat(64),
        preparedFields: { title: 'label', url: 'private_url', text: ['body'], date_default: 'hidden_alias' },
        filterFields: [{ name: 'place_name', column: 'place' }, { name: 'hidden_alias', column: 'secret' }],
        dateFields: [{ name: 'visible', column: 'shown_date' }, { name: 'hidden_alias', column: 'secret_date' }],
      }));
      if (url.pathname === '/v1/record') {
        assert.equal(url.searchParams.get('configVersion'), 'a'.repeat(64));
        return Response.json({ ...raw, configVersion: 'a'.repeat(64), values });
      }
      return Response.json({
        configVersion: 'a'.repeat(64),
        request: JSON.parse(String(init?.body)),
        results: ['primary', 'sibling'].map((source_id) => ({
          ...raw, source_id,
          facets: { place_name: ['safe'], hidden_alias: 'hidden' },
          dates: { visible: 'safe', hidden_alias: 'hidden' },
          passage_url: '/passage', page_url: '/page',
          snippet: { field: 'body', text: 'passage', url: '/doc', page_url: '/page', page_end_url: '/page-end' },
        })),
      });
    },
  });
  // Unscoped facets on multi-source catalog still requires dataset selection before any transport call;
  // unscoped search without dataset now fans out across disclosed sources (Req 4).
  await assert.rejects(() => client.facets({}, { snapshot }), { code: 'invalid_search_request' });
  assert.deepEqual(calls, []);
  const { results } = await client.search({ dataset: 'docs' }, { snapshot }) as any;
  assert.deepEqual(calls, ['/v1/catalogs', '/v1/search']);
  for (const hit of results) {
    assert.equal(hit.title, 'Label');
    for (const key of ['id', 'member_key', 'record', 'url', 'source_url', 'publication_date']) {
      assert.equal(Object.hasOwn(hit, key), false, key);
    }
    assert.deepEqual(hit.facets, { place_name: ['safe'] });
    assert.deepEqual(hit.dates, { visible: 'safe' });
    assert.equal(Object.hasOwn(hit.locator, 'primaryKey'), false);
    assert.equal(hit.locator.versionId, null);
  }
  assert.equal(results.length, 1);
  assert.equal(results[0].source_id, 'primary');
  assert.deepEqual(results[0].snippet, { field: 'body', text: 'passage' });
  assert.equal(results[0].passage_url, undefined);
  assert.equal(results[0].page_url, undefined);

  const record = await client.record('primary:P:S', { snapshot }) as any;
  const projected = { data: { public: 'leaf' }, items: [{ public: 'element' }] };
  assert.deepEqual(record.values, projected);
  assert.equal(record.record, undefined);
  assert.equal(record.title, 'Label');
  for (const key of ['id', 'member_key', 'url', 'source_url', 'publication_date']) {
    assert.equal(Object.hasOwn(record, key), false, key);
  }
  assert.equal(Object.hasOwn(record.locator, 'primaryKey'), false);

  const unmapped = structuredClone(snapshot);
  delete unmapped.catalog.extensions!['urn:ddk:search:source-map'];
  await assert.rejects(() => client.search({ dataset: 'docs' }, { snapshot: unmapped }), { code: 'search_not_indexed' });
  const conflicting = { ...snapshot, searchSourceMap: { primary: { dataset: 'other' } } };
  await assert.rejects(() => client.search({ dataset: 'docs' }, { snapshot: conflicting }), { code: 'invalid_search_config' });
  const zeroGrant = structuredClone(snapshot);
  delete zeroGrant.catalog.extensions!['urn:ddk:catalog:assembly'];
  zeroGrant.definitions = {};
  const zero = await client.record('primary:P:S', { snapshot: zeroGrant }) as any;
  assert.deepEqual(zero.values, {});
  assert.equal(zero.id, undefined);
});

test('SereneDB refresh revalidates search and facet predicates before retry, including cold mapped predicates', async () => {
  const snapshot = roundThreeSearchSnapshot();
  const request = { dataset: 'docs', filters: { region: ['R'] } };
  for (const method of ['search', 'facets'] as const) {
    let configCalls = 0;
    let posts = 0;
    const client = new SereneDbSearchClient({
      baseUrl: 'https://search.example',
      fetchImpl: async (input) => {
        if (String(input).endsWith('/v1/catalogs')) {
          configCalls++;
          return Response.json(wireMetadata({
            configVersion: String(configCalls).padStart(64, '0'),
            filterFields: [{ name: 'region', column: configCalls === 1 ? 'place' : 'private' }],
          }));
        }
        posts++;
        return Response.json({ error: 'stale' }, { status: 409 });
      },
    });
    await assert.rejects(
      () => client[method]({ ...request, field: 'region' }, { snapshot }),
      { code: 'invalid_search_request' },
    );
    assert.equal(configCalls, 2, method);
    assert.equal(posts, 1, method);
  }

  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async (input) => {
      assert.match(String(input), /\/v1\/catalogs$/);
      return Response.json(wireMetadata({
        filterFields: [{ name: 'region', column: 'place', expansionColumn: 'private' }],
        dateFields: [{ name: 'default', column: 'private' }],
        preparedFields: { identifiers: 'private', date_default: 'default' },
      }));
    },
  });
  for (const predicate of [
    { include_descendants: ['region'] }, { date_from: '2026-01-01' },
    { date_to: '2026-01-01' }, { identifier: 'private-id' },
  ]) {
    await assert.rejects(
      () => client.search({ dataset: 'docs', ...predicate }, { snapshot }),
      { code: 'invalid_search_request' },
    );
  }
});

test('SereneDB facets prioritize date descriptors, cap fan-out, and spend one timeout across refresh', async (t) => {
  let now = 1_000;
  const timeouts: number[] = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  let catalogs = 0;
  const posts: string[] = [];
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example', timeoutMs: 100,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/v1/catalogs')) {
        now += 10;
        catalogs++;
        return Response.json(wireMetadata({
          configVersion: String(catalogs).padStart(64, '0'),
          filterFields: Array.from({ length: 20 }, (_, i) => ({ name: `field-${i}`, column: 'place' })),
          dateFields: [{ name: 'field-0', column: catalogs === 1 ? 'shown_date' : 'private' }],
        }));
      }
      const parsed = JSON.parse(String(init?.body));
      const { field, fields, configVersion } = parsed;
      if (Array.isArray(fields)) {
        posts.push(...fields);
        now++;
        return Response.json({
          configVersion,
          request: parsed.request,
          facets: Object.fromEntries(fields.map((f: string) => [f, { values: [{ value: 'R' }], missingCount: 0, hasMore: false }])),
        });
      }
      posts.push(field);
      now++;
      return catalogs === 1
        ? Response.json({ configVersion: '2'.padStart(64, '0') })
        : Response.json({ field, request: parsed.request, configVersion, values: [{ value: 'R' }] });
    },
  });
  const snapshot = roundThreeSearchSnapshot();
  await assert.rejects(() => client.facets({ dataset: 'docs', field: 'field-0' }, { snapshot }),
    { code: 'invalid_search_request' });
  assert.deepEqual(posts, ['field-0']);
  assert.deepEqual(timeouts, [100, 90, 89]);
  const automatic = await client.facets({ dataset: 'docs' }, { snapshot }) as any;
  assert.equal(Object.keys(automatic.facets).length, 16);
  assert.equal(posts.length, 17);
  assert.equal(automatic.facets['field-0'], undefined);
  assert.equal(automatic.facets['field-17'], undefined);
  assert.deepEqual(automatic.facets['field-16'], [{ value: 'R' }]);
});

test('public writer output withholds incomplete native keys, IDs, and citation URLs', async () => {
  const fixture = roundFourFixtures();
  const catalog = fixture.partial;
  const assembly = catalog.extensions['urn:ddk:catalog:assembly'];
  const definitions = assembly.datasetDefinitions;
  assert.deepEqual(catalog.identities, []);
  assert.deepEqual(definitions.observations.properties.map(({ name }: any) => name), ['id', 'note']);
  assert.ok(definitions.observations.properties.every((field: object) => !Object.hasOwn(field, 'primaryKey')));
  const native = fixture.hit;
  const snapshot = {
    ...roundThreeSearchSnapshot(),
    catalog,
    definitions,
    searchSourceMap: {
      archive_: { dataset: 'observations', keyFields: ['id', 'station_code'], directTextFields: ['note'] },
      sibling: { dataset: 'observations' },
      ' archive': { dataset: 'observations' },
    },
  };
  const configVersion = 'f'.repeat(64);
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v1/catalogs') return Response.json(wireMetadata({ configVersion, preparedFields: { url: 'source_url', text: ['note'] } }));
      if (pathname === '/v1/record') return Response.json({ ...native, configVersion, record: { id: 12, note: 'Public note' } });
      assert.equal(JSON.parse(String(init?.body)).source_id, 'archive_');
      return Response.json({ request: JSON.parse(String(init?.body)), configVersion, results: [native, { ...native, source_id: 'sibling' }] });
    },
  });
  const { results } = await client.search({ dataset: 'observations' }, { snapshot }) as any;
  assert.equal(results.length, 1);
  assert.deepEqual(results[0].snippet, {
    field: 'note', text: 'Public note', spans: [{ start: 0, end: 6 }],
  });
  for (const value of [results[0], await client.record(native.id, { snapshot })]) {
    assert.equal(value.locator.versionId, null);
    assert.equal(value.locator.primaryKey, undefined);
    for (const key of ['id', 'member_key', 'record', 'url', 'source_url', 'page_url', 'passage_url', 'listed_on']) {
      assert.equal(Object.hasOwn(value, key), false, key);
    }
  }
  assert.deepEqual((await client.record(native.id, { snapshot })).values, { note: 'Public note' });
  await assert.rejects(client.search({ filters: { source_id: ['archive'] } }, { snapshot }), { code: 'unknown_dataset' });
  await assert.rejects(client.record('archive:12:private-station', { snapshot }), { code: 'unknown_dataset' });
});

let sharedFixture: any;
function roundFourFixtures() {
  return sharedFixture ??= JSON.parse(execFileSync(testPython(), [
    resolve(VIEWER_ROOT, '../tests/round_four_fixture.py'),
  ], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }));
}

test('native array facet and expansion columns require element grants while scalar filters survive whole-column grants', async () => {
  const snapshot = roundThreeSearchSnapshot();
  const assembly = (snapshot.catalog.extensions as any)['urn:ddk:catalog:assembly'];
  snapshot.definitions.docs!.properties!.push(
    { name: 'tags', logicalType: 'array', items: { name: 'item', logicalType: 'string' } },
    { name: 'descendants', logicalType: 'array', items: { name: 'item', logicalType: 'string' } },
    { name: 'office', logicalType: 'string' },
  );
  const paths = assembly.disclosedDefinitionPaths.docs;
  paths.push([{ field: 'tags' }], [{ field: 'descendants' }], [{ field: 'office' }]);
  const metadata = wireMetadata({
    filterFields: [
      { name: 'tag', column: 'tags', expansionColumn: 'descendants' },
      { name: 'office', column: 'office' },
    ],
  });
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/v1/catalogs')) return Response.json(metadata);
      const wire = JSON.parse(String(init?.body));
      return Response.json({
        field: wire.field, request: wire.request ?? wire, configVersion: metadata.configVersion,
        values: [{ value: 'one' }],
        results: [{ source_id: 'primary', facets: { tag: ['one'], office: ['SENATE'] } }],
      });
    },
  });
  // Array column without {each: true} is stripped, while whole-column disclosed scalar 'office' survives!
  assert.deepEqual((await client.search({ dataset: 'docs' }, { snapshot }) as any).results[0].facets, { office: ['SENATE'] });
  assert.deepEqual((await client.facets({ dataset: 'docs', field: 'office' }, { snapshot })).values, [{ value: 'one' }]);
  await assert.rejects(client.search({ dataset: 'docs', filters: { tag: ['one'] } }, { snapshot }),
    { code: 'invalid_search_request' });
  await assert.rejects(client.facets({ dataset: 'docs', field: 'tag' }, { snapshot }),
    { code: 'invalid_search_request' });
  paths.push([{ field: 'tags' }, { each: true }]);
  assert.deepEqual((await client.facets({ dataset: 'docs', field: 'tag' }, { snapshot })).values, [{ value: 'one' }]);
  await assert.rejects(client.search({ dataset: 'docs', include_descendants: ['tag'] }, { snapshot }),
    { code: 'invalid_search_request' });
  for (const limit of ['1', true, 1.5, null]) {
    await assert.rejects(client.facets({ dataset: 'docs', field: 'tag', limit } as any, { snapshot }),
      { code: 'invalid_search_request' });
  }
});

test('SereneDB exact wire names, authorized recency and ordered rowIdentity govern restricted results', async () => {
  const snapshot = roundThreeSearchSnapshot();
  const definitions = snapshot.definitions.docs as any;
  definitions.customProperties = [{ vendor: 'ddk', property: 'rowIdentity', value: ['label', 'part'] }];
  snapshot.searchSourceMap = { primary: { dataset: 'docs', keyFields: ['label', 'part'] } };
  const dateDefault = 'shown_date';
  const posts: Record<string, unknown>[] = [];
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async (input, init) => {
      const configVersion = 'a'.repeat(64);
      if (String(input).endsWith('/v1/catalogs')) return Response.json(wireMetadata({
        configVersion,
        filterFields: [{ name: 'exposed', column: 'hidden_alias' },
          { name: 'hidden_alias', column: 'private', expansionColumn: 'private_expansion' }],
        dateFields: [{ name: 'released', column: 'shown_date' }, { name: 'shown_date', column: 'private_date' }],
        preparedFields: { date_default: dateDefault, url: 'label', text: ['body'] },
      }));
      posts.push(JSON.parse(String(init?.body)));
      return Response.json({ request: posts.at(-1), configVersion, results: [{
        source_id: 'primary', id: 'primary:label:part', member_key: 'label:part',
        source_url: 'https://example.com/file.pdf',
        passage_url: '/passage?id=primary%3Alabel%3Apart',
        snippet: { field: 'body', text: 'visible', url: 'https://example.com/file.pdf#page=2&secret=1', page: 2 },
        facets: { exposed: ['yes'], hidden_alias: ['private'] },
        dates: { released: '2026-01-01', shown_date: 'private' },
      }] });
    },
  });
  for (const request of [
    { filters: { hidden_alias: ['private'] } }, { missing_filters: ['hidden_alias'] },
    { include_descendants: ['hidden_alias'] }, { date_field: 'shown_date' },
    { sort: ['newest'] }, { sort: 1 }, { sort: true }, { sort: {} }, { sort: 'unknown' }, { sort: '' },
    { sort: 'newest' }, { sort: 'recency' }, { filters: { place: ['backing-only'] } },
  ]) {
    await assert.rejects(client.search({ dataset: 'docs', ...request } as any, { snapshot }), { code: 'invalid_search_request' });
  }
  await assert.rejects(client.facets({ dataset: 'docs', field: 'hidden_alias' }, { snapshot }),
    { code: 'invalid_search_request' });
  assert.equal(posts.length, 0);
  const { results: [hit] } = await client.search({ dataset: 'docs', sort: 'newest', date_field: 'released' }, { snapshot }) as any;
  assert.deepEqual(hit.locator.primaryKey, { label: 'label', part: 'part' });
  assert.deepEqual(hit.facets, { exposed: ['yes'] });
  assert.deepEqual(hit.dates, { released: '2026-01-01' });
  assert.deepEqual(hit.snippet, { field: 'body', text: 'visible' });
  assert.equal(hit.passage_url, undefined);
  assert.equal(posts[0]?.sort, 'recency');

  const fields = [{ name: 'label' }, { name: 'part' }];
  for (const key of ['a:b:c', 'a']) {
    assert.deepEqual(decodeSereneDbMemberKey(key, fields), { member_key: key });
  }
});

test('unusable 200 metadata leaves SereneDB cold for all restricted operations', async () => {
  const snapshot = roundThreeSearchSnapshot();
  for (const operation of ['search', 'facets', 'record'] as const) {
    const valid = wireMetadata();
    const malformed = [
      '{"configVersion":', '[]', '{}',
      ...[
        { ...valid, configVersion: 'A'.repeat(64) },
        { ...valid, configVersion: 'a'.repeat(63) },
        { ...valid, filterFields: [{ name: 'label' }] },
        { ...valid, filterFields: [1] },
        { ...valid, filterFields: undefined },
        { ...valid, dateFields: null },
        { ...valid, preparedFields: undefined },
        { ...valid, preparedFields: { ...valid.preparedFields, key: undefined } },
        { ...valid, preparedFields: { ...valid.preparedFields, key: 'station_code' } },
        { ...valid, preparedFields: { ...valid.preparedFields, date_default: 'unknown_field' } },
        { ...valid, preparedFields: { ...valid.preparedFields, url: 1 } },
      ].map((value) => JSON.stringify(value)),
    ];
    let calls = 0;
    const client = new SereneDbSearchClient({
      baseUrl: 'https://search.example',
      fetchImpl: async (input) => {
        assert.match(String(input), /\/v1\/catalogs$/);
        return new Response(malformed[calls++]);
      },
    });
    for (const _item of malformed) {
      const operationCall = operation === 'record' ? client.record('primary:p', { snapshot }) :
        client[operation]({ dataset: 'docs' }, { snapshot });
      await assert.rejects(operationCall, { code: 'search_unavailable', status: 502 });
    }
    assert.equal(calls, malformed.length);
  }
});

test('terminal native revision conflicts have the same result across search, facets, and record', async () => {
  const snapshot = roundThreeSearchSnapshot();
  for (const status of [200, 409]) {
    for (const operation of ['search', 'facets', 'record'] as const) {
      let calls = 0;
      const client = new SereneDbSearchClient({
        baseUrl: 'https://search.example',
        fetchImpl: async (input) => {
          if (String(input).endsWith('/v1/catalogs')) return Response.json(wireMetadata({
            configVersion: 'a'.repeat(64), filterFields: [{ name: 'region', column: 'place' }],
          }));
          calls++;
          return Response.json({ configVersion: 'b'.repeat(64) }, { status });
        },
      });
      const operationCall = operation === 'record' ? client.record('primary:p', { snapshot }) :
        client[operation]({ dataset: 'docs', field: 'region' }, { snapshot });
      await assert.rejects(operationCall, { code: 'search_conflict', status: 409 });
      assert.equal(calls, operation === 'record' ? 1 : 2);
    }
  }
});

async function mountWriterCatalog(
  id: string, catalog: any, catalogId?: string, parquet?: Uint8Array, bucket = new MockR2Bucket(),
) {
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  const lock = JSON.parse(readFileSync(join(wsDir, 'catalog.lock.json'), 'utf8'));
  if (lock.catalogOptions) lock.catalogOptions.audience = catalog.audience;
  const report = new Uint8Array(readFileSync(join(wsDir, 'catalog.report.json')));
  if (parquet) {
    const rep = catalog.representations[0];
    const path = 'data/test.parquet';
    rep.location = `r2://bucket/${id}/${path}`;
    lock.files.push({ path, sha256: await sha256HexWeb(parquet), role: 'data', identity: rep.id, sizeBytes: parquet.length });
    bucket.put(`${id}/${path}`, parquet, 'parquet');
  }
  const bytes = new TextEncoder().encode(exactStringify(catalog, 0));
  lock.extensions['urn:ddk:catalog:output-set'][0].sha256 = await sha256HexWeb(bytes);
  const lockBytes = new TextEncoder().encode(JSON.stringify(lock));
  bucket.put(`${id}/catalog.ddk.json`, bytes, 'catalog');
  bucket.put(`${id}/catalog.lock.json`, lockBytes, 'lock');
  bucket.put(`${id}/catalog.report.json`, report, 'report');
  const registration = {
    id, prefix: id, lockSha256: await sha256HexWeb(lockBytes), catalogId, searchSourceMap: { archive_: 'observations' },
  };
  const container = createPlatformContainer({
    env: {
      DDK_R2_BUCKET: bucket,
      DDK_CATALOG_REGISTRATIONS: JSON.stringify([registration]),
      DDK_SERENEDB_URL: 'https://search.example',
    },
    fetchImpl: async (url, init) => String(url).endsWith('/v1/catalogs')
      ? Response.json(wireMetadata()) : Response.json({ request: JSON.parse(String(init?.body)), configVersion: 'a'.repeat(64), results: [] }),
  });
  return { bucket, registration, ...container };
}

test('Edge refuses a readable zero-grant public writer output before reading Parquet', async () => {
  const catalog = roundFourFixtures().zero;
  assert.equal(catalog.extensions['urn:ddk:catalog:assembly'].disclosedDefinitionPaths, undefined);
  const { catalogService, bucket } = await mountWriterCatalog('zero-grants', catalog);
  const snap = await catalogService.snapshot('zero-grants');
  const request = {
    catalogId: snap.id, catalogSha256: snap.identity.catalogSha256, datasetId: snap.catalog.datasets[0]!.id,
    versionId: snap.catalog.versions[0]!.id, representationId: snap.catalog.representations[0]!.id,
  };
  const before = bucket.rangeReads.length;
  for (const read of [{}, { columns: ['id'] },
    { filters: [{ column: 'id', op: 'eq', value: 1 }] },
    { filter: { path: [{ field: 'id' }], equals: 1 } },
  ]) {
    const result = await catalogService.read({ ...request, ...read }) as ReadResult;
    assert.equal(result.status, 'refused');
    assert.match(result.reason ?? '', /No columns/);
  }
  assert.equal(bucket.rangeReads.length, before);
  assert.deepEqual(bucket.headCalls, []);
});

test('Edge returns the last supported sorted page without an unusable cursor', async () => {
  const catalog = structuredClone(roundFourFixtures().partial);
  const assembly = catalog.extensions['urn:ddk:catalog:assembly'];
  assembly.datasetDefinitions.observations.properties = [{ name: 'score', logicalType: 'integer' }];
  assembly.disclosedDefinitionPaths.observations = [[{ field: 'score' }]];
  const { catalogService } = await mountWriterCatalog('sorted-window', catalog, catalog.id, buildMultiRowGroupInt64Parquet(10_005, 2500));
  const snap = await catalogService.snapshot('sorted-window');
  const binding = {
    catalogId: snap.id, catalogSha256: snap.identity.catalogSha256, datasetId: snap.catalog.datasets[0]!.id,
    versionId: snap.catalog.versions[0]!.id, representationId: snap.catalog.representations[0]!.id,
  };
  const sort = [{ column: 'score', direction: 'asc' }];
  const result = await catalogService.read({ ...binding, sort, limit: 10, offset: 9990 }) as ReadResult;
  assert.equal(result.status, 'ok');
  assert.equal(result.returned, 10);
  assert.equal(result.total, 10_005);
  assert.equal(result.nextCursor, undefined);
});

test('cold MCP lookup discovers canonical IDs without hints and verifies stale hints', async () => {
  const catalog = roundFourFixtures().partial;
  const stale = 'urn:test:stale-hint';
  for (const hint of [catalog.id, undefined, stale]) {
    const { catalogService, searchEngine } = await mountWriterCatalog('cold-registration', catalog, hint);
    const lookup = (catalogId: string) => handleMcpRequest({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'catalog_search', arguments: { catalogId } },
    }, { store: catalogService, access: catalogService as any, searchEngine }) as Promise<any>;
    if (hint === stale) assert.partialDeepStrictEqual((await lookup(stale)).result.structuredContent.error, { code: 'unknown_catalog', status: 404 });
    assert.equal((await lookup(catalog.id)).result.structuredContent.status, 'succeeded');
  }
});

test('MCP checks each matching hint and Edge reuses three snapshots and retains IDs after eviction', async () => {
  const catalog = roundFourFixtures().partial;
  const bucket = new MockR2Bucket();
  const stale = await mountWriterCatalog('stale', { ...catalog, id: 'urn:test:stale' }, catalog.id, undefined, bucket);
  const main = await mountWriterCatalog('main', catalog, catalog.id, undefined, bucket);
  const last = await mountWriterCatalog('last', { ...catalog, id: 'urn:test:last' }, undefined, undefined, bucket);
  const fourth = await mountWriterCatalog('fourth', { ...catalog, id: 'urn:test:fourth' }, undefined, undefined, bucket);
  const fifth = await mountWriterCatalog('fifth', { ...catalog, id: 'urn:test:fifth' }, undefined, undefined, bucket);
  const sixth = await mountWriterCatalog('sixth', { ...catalog, id: 'urn:test:sixth' }, undefined, undefined, bucket);
  const seventh = await mountWriterCatalog('seventh', { ...catalog, id: 'urn:test:seventh' }, undefined, undefined, bucket);
  const service = new CloudflareEdgeCatalogService(
    new CloudflareR2ObjectStore({ bucket }),
    [
      stale.registration,
      main.registration,
      last.registration,
      fourth.registration,
      fifth.registration,
      sixth.registration,
      seventh.registration,
    ],
    'public',
    true,
  );
  const reply = await handleMcpRequest({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'catalog_search', arguments: { catalogId: catalog.id } },
  }, { store: service, access: service as any, searchEngine: main.searchEngine }) as any;
  assert.equal(reply.result.structuredContent.status, 'succeeded');
  const ids = ['stale', 'main', 'last', 'fourth', 'fifth', 'sixth'];
  const snapshots = [];
  for (const id of ids) snapshots.push(await service.snapshot(id));
  for (const [index, id] of ids.entries())
    assert.strictEqual(await service.snapshot(id), snapshots[index]);
  await service.snapshot('seventh');
  const entry = (await service.list()).catalogs.find(({ id }) => id === 'stale');
  assert.equal(entry.admission, 'not_loaded');
  assert.equal(entry.catalogId, 'urn:test:stale');
});

test('Viewer and Python MCP count canonical stacks and refuse missing public grants on identical input', async () => {
  for (const [granted, fixture] of Object.entries(roundFourFixtures().ontology) as Array<[string, any]>) {
    const snap = {
      ...roundThreeSearchSnapshot(),
      catalog: fixture.catalog, title: 'Public writer catalog',
      identity: { catalogSha256: 'a'.repeat(64), lockSha256: 'b'.repeat(64), reportSha256: 'c'.repeat(64) },
    };
    const copies = ['registration-a', 'registration-b'];
    const reply = await handleMcpRequest({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_ontology', arguments: {} },
    }, {
      access: {} as any,
      store: {
        list: async () => ({ catalogs: copies.map((id) => ({ id })) as any, unavailable: [] }),
        snapshot: async (id) => ({ ...snap, id }),
      },
    }) as any;
    const result = reply.result.structuredContent;
    assert.equal(result.summary.sharedConceptCount, fixture.python.summary.sharedConceptCount);
    assert.deepEqual(result.concepts[0].catalogIds, [snap.catalog.id]);
    assert.deepEqual(result.concepts[0].catalogIds, fixture.python.concepts[0].catalogIds);
    const registrations = result.concepts[0].occurrences.filter((occ: any) => occ.resolved).map((occ: any) => occ.registrationId);
    assert.deepEqual(registrations, granted === 'true' ? copies : []);
    assert.equal(fixture.python.concepts[0].occurrences.filter((occ: any) => occ.resolved).length, granted === 'true' ? 1 : 0);
  }
});

test('SereneDB cancels a streaming response as soon as its byte allocation is exceeded', async () => {
  let cancelled = false;
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1));
      },
      cancel() { cancelled = true; },
    })),
  });
  await assert.rejects(client.catalogs(), { code: 'search_error' });
  assert.equal(cancelled, true);
});

test('restricted search keeps granted identity and URL without page metadata', async () => {
  const fixture = roundFourFixtures();
  for (const [catalog, raw, keyDisclosed, urlDisclosed] of [
    [fixture.urlOnly, fixture.hit, false, true],
    [fixture.keyOnly, fixture.hit, true, false],
    [fixture.full, fixture.sidecarHit, true, true],
    [fixture.full, fixture.hit, true, true],
  ] as const) {
    const snapshot = {
      ...roundThreeSearchSnapshot(), catalog,
      definitions: catalog.extensions['urn:ddk:catalog:assembly'].datasetDefinitions,
      searchSourceMap: { archive_: { dataset: 'observations', keyFields: ['id', 'station_code'], directTextFields: ['note'] } },
    };
    const client = new SereneDbSearchClient({
      baseUrl: 'https://search.example',
      fetchImpl: async (url, init) => String(url).endsWith('/v1/catalogs')
        ? Response.json(wireMetadata({ preparedFields: { url: 'source_url', text: ['note'] } }))
        : Response.json({ request: JSON.parse(String(init?.body)), configVersion: 'a'.repeat(64), results: [raw] }),
    });
    const { results: [hit] } = await client.search({}, { snapshot }) as any;
    assert.equal(hit.snippet.text, 'Public note');
    assert.equal(Object.hasOwn(hit, 'id'), keyDisclosed);
    assert.equal(Object.hasOwn(hit, 'source_url'), urlDisclosed);
    assert.equal(Object.hasOwn(hit, 'listed_on'), false);
    assert.deepEqual(hit.locator.primaryKey, keyDisclosed ? { id: 12, station_code: 'private-station' } : undefined);
    // The response confirms the restricted search fields, so its score is now verified.
    assert.equal(hit.score, raw.score);
    assert.equal(Object.hasOwn(hit.snippet, 'score'), false);
    for (const name of ['page', 'page_end', 'page_url', 'page_end_url', 'passage_url']) {
      assert.equal(Object.hasOwn(hit, name), false, name);
      assert.equal(Object.hasOwn(hit.snippet, name), false, `snippet.${name}`);
    }
    assert.equal(Object.hasOwn(hit.snippet, 'url'), false);
  }
});

test('restricted corpus snippets and native member keys follow source evidence', async () => {
  const { full, hit: raw } = structuredClone(roundFourFixtures());
  const assembly = full.extensions['urn:ddk:catalog:assembly'];
  const definitions = assembly.datasetDefinitions;
  definitions.observations.properties.push(...['member_key', 'body', 'private_note'].map((name) => ({ name, logicalType: 'string' })));
  const paths = assembly.disclosedDefinitionPaths.observations;
  paths.push([{ field: 'body' }]);
  raw.snippet.field = 'body';
  const target: SearchSourceMapTarget = { dataset: ' observations ' };
  const snapshot = {
    ...roundThreeSearchSnapshot(), catalog: full, definitions, searchSourceMap: { archive_: target },
  };
  let key = 'member_key';
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async (url, init) => String(url).endsWith('/v1/catalogs')
      ? Response.json(wireMetadata({ preparedFields: { key, url: 'source_url', date_default: null } }))
      : Response.json({ request: JSON.parse(String(init?.body)), configVersion: 'a'.repeat(64), results: [raw] }),
  });
  async function hit() {
    const { results: [result] } = await client.search({}, { snapshot }) as any;
    return result;
  }
  const withheld = await hit();
  assert.equal(withheld.member_key, undefined);
  assert.equal(withheld.snippet.redacted, true);
  paths.push([{ field: 'member_key' }]);
  assert.equal((await hit()).locator.primaryKey, undefined);
  target.snippetSourceFields = { body: ['body', 'private_note'] };
  assert.equal((await hit()).snippet.redacted, true);
  paths.push([{ field: 'private_note' }]);
  assert.equal((await hit()).snippet.text, 'Public note');

  target.keyFields = ['id', 'station_code'];
  assert.equal((await hit()).member_key, undefined, 'physical member_key shadows a different logical key');
  key = 'station_code';
  await assert.rejects(client.catalogs(), { code: 'search_unavailable' });
});

test('record lookup verifies and decodes the returned canonical identity', async () => {
  const catalog = roundFourFixtures().full;
  const snapshot = {
    ...roundThreeSearchSnapshot(), catalog,
    definitions: catalog.extensions['urn:ddk:catalog:assembly'].datasetDefinitions,
    searchSourceMap: { archive_: { dataset: 'observations', keyFields: ['id', 'station_code'] } },
  };
  const record = {
    configVersion: 'a'.repeat(64), id: 'archive_:17:canonical', member_key: '17:canonical',
    source_id: 'archive_', record: { id: 17, note: 'public' },
  };
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async (url) => String(url).endsWith('/v1/catalogs')
      ? Response.json(wireMetadata()) : Response.json(record),
  });
  const result = await client.record('archive_:old', { snapshot }) as any;
  assert.deepEqual(result.locator.primaryKey, { id: 17, station_code: 'canonical' });
  record.source_id = 'sibling';
  await assert.rejects(client.record('archive_:old', { snapshot }), { code: 'search_error' });
});

test('search date predicates and display require an explicit default-date descriptor', async () => {
  const snapshot = roundThreeSearchSnapshot();
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async (url, init) => String(url).endsWith('/v1/catalogs')
      ? Response.json(wireMetadata({ dateFields: [{ name: 'publication_date', column: 'shown_date' }] }))
      : Response.json({ request: JSON.parse(String(init?.body)), configVersion: 'a'.repeat(64), results: [{ source_id: 'primary', publication_date: '2000-01-01' }] }),
  });
  for (const args of [{ date_from: '2000-01-01' }, { date_to: '2000-01-01' }, { sort: 'recency' }]) {
    await assert.rejects(client.search({ dataset: 'docs', ...args }, { snapshot }), { code: 'invalid_search_request' });
  }
  const { results: [hit] } = await client.search({ dataset: 'docs', sort: null }, { snapshot }) as any;
  assert.equal(hit.publication_date, undefined);
});

test('Edge projects granted Parquet struct children and refuses composite predicates before dispatch', async () => {
  const parquet = execFileSync(testPython(), ['-c', `
import sys, pyarrow as pa, pyarrow.parquet as pq
buf = pa.BufferOutputStream()
pq.write_table(pa.Table.from_pylist([{
    "meta": {"public_note": "visible", "secret_ssn": "secret"},
    "notes": [{"secret_ssn": "hidden item"}],
}]), buf)
sys.stdout.buffer.write(buf.getvalue().to_pybytes())
`]);
  const catalog = structuredClone(roundFourFixtures().nested);
  const assembly = catalog.extensions['urn:ddk:catalog:assembly'];
  assembly.datasetDefinitions.observations.properties.push({ name: 'notes', logicalType: 'array' });
  assembly.disclosedDefinitionPaths.observations.push([{ field: 'notes' }]);
  const { catalogService, bucket } = await mountWriterCatalog('nested-grants', catalog, undefined, parquet);
  const snap = await catalogService.snapshot('nested-grants');
  const binding = {
    catalogId: snap.id, catalogSha256: snap.identity.catalogSha256, datasetId: snap.catalog.datasets[0]!.id,
    versionId: snap.catalog.versions[0]!.id, representationId: snap.catalog.representations[0]!.id,
  };
  // Missing parent grants on `meta` refuse before any R2 dispatch.
  for (const args of [
    { filters: [{ column: 'meta', op: 'eq', value: { public_note: 'visible' } }] },
    { filter: { path: [{ field: 'meta' }], equals: { public_note: 'visible' } } },
    { filter: { path: [{ field: 'meta' }, { field: 'public_note' }], equals: 'visible' } },
    { sort: [{ column: 'meta', direction: 'asc' }] },
  ]) {
    await assert.rejects(catalogService.read({ ...binding, ...args }), { code: 'disclosure_refused', status: 403 });
  }
  assert.deepEqual(bucket.headCalls, []);
  assert.equal(bucket.rangeReads.some(({ key }) => key.endsWith('.parquet')), false);
  // Parent-granted modeled array (`notes`) defers kind decision to physical Parquet footer (Sol 8),
  // then still refuses with 403 disclosure_refused because Parquet confirms `notes` is a list.
  await assert.rejects(
    catalogService.read({ ...binding, sort: [{ column: 'notes', direction: 'asc' }] }),
    { code: 'disclosure_refused', status: 403 },
  );
  const result = await catalogService.read(binding) as ReadResult;
  assert.deepEqual(result.rows, [{ meta: { public_note: 'visible' }, notes: [] }]);
});

test('Exact row projection keeps disclosed array children and literal transport key names', () => {
  const row = {
    meta: [{ $object: [
      ['$number', 'literal'], ['$object', 'other literal'], ['count', { $number: '9007199254740993' }],
      ['secret_ssn', 'secret'],
    ] }],
  } as ExactObject;
  const paths = ['$number', '$object', 'count'].map((field) => [{ field: 'meta' }, { each: true as const }, { field }]);
  assert.deepEqual(projectExactRowByFieldPaths(row, paths), {
    meta: [{ $object: [['$number', 'literal'], ['$object', 'other literal'], ['count', { $number: '9007199254740993' }]] }],
  });
});

test('Edge preserves dates and timestamps, and an array parent grant withholds every element', async () => {
  const parquet = execFileSync(testPython(), ['-c', `
from datetime import date, datetime
import sys, pyarrow as pa, pyarrow.parquet as pq
day = date(1970, 1, 3)
ts = datetime(1970, 1, 1, 0, 0, 1, 234)
buf = pa.BufferOutputStream()
pq.write_table(pa.Table.from_pylist([{
    "date": day, "ts": ts, "dates": [day], "timestamps": [ts],
    "scalars": ["secret"], "objects": [{"private": "secret"}], "arrays": [["secret"]],
    "fake_date": {"type": "date", "days": 100},
}]).append_column("json_value", pa.array(['{"private":"secret"}'], type=pa.json_())), buf)
sys.stdout.buffer.write(buf.getvalue().to_pybytes())
`]);
  const catalog = structuredClone(roundFourFixtures().nested);
  const assembly = catalog.extensions['urn:ddk:catalog:assembly'];
  const cols = ['date', 'ts', 'dates', 'timestamps', 'scalars', 'objects', 'arrays', 'fake_date', 'json_value'];
  assembly.datasetDefinitions.observations.properties = cols.map((name) => name === 'fake_date' || name === 'json_value' ? { name, logicalType: 'date' } : { name });
  assembly.disclosedDefinitionPaths.observations = [
    ...cols.map((field) => [{ field }]), ...['dates', 'timestamps'].map((field) => [{ field }, { each: true }]),
  ];
  const { catalogService } = await mountWriterCatalog('temporal-grants', catalog, undefined, parquet);
  const snap = await catalogService.snapshot('temporal-grants');
  const request = {
    catalogId: snap.id, catalogSha256: snap.identity.catalogSha256, datasetId: snap.catalog.datasets[0]!.id,
    versionId: snap.catalog.versions[0]!.id, representationId: snap.catalog.representations[0]!.id,
  };
  const result = await catalogService.read(request) as ReadResult;
  for (const predicate of [
    { filters: [{ column: 'scalars', op: 'eq', value: 'secret' }] },
    { sort: [{ column: 'scalars', direction: 'asc' }] },
    { sort: [{ column: 'json_value', direction: 'asc' }] },
    { filters: [{ column: 'json_value', op: 'eq', value: '{}' }] },
  ]) {
    await assert.rejects(catalogService.read({ ...request, ...predicate } as any),
      { code: 'disclosure_refused', status: 403 });
  }
  await assert.rejects(catalogService.read({
    ...request, filters: [{ column: 'dates', op: 'eq', value: ['1970-01-03'] }],
  } as any), { code: 'invalid_filter', status: 400 });
  const date = { type: 'date', days: { $number: '2' } };
  const ts = { type: 'timestamp', unit: 'us', value: { $number: '1000234' } };
  assert.deepEqual(result.rows, [{ date, ts, dates: [date], timestamps: [ts], scalars: [], objects: [], arrays: [] }]);
});

test('MCP distinguishes an exhausted cold scan from its probe and time limits', async (t) => {
  async function lookup(count: number, probe?: 'pending' | 'rejected') {
    return handleMcpRequest({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'catalog_search', arguments: { catalogId: 'urn:test:unknown' } },
    }, {
      access: {} as any,
      searchEngine: { isConfigured: () => true } as any,
      store: {
        list: async () => ({
          catalogs: Array.from({ length: count }, (_, i) => ({ id: `reg-${i}` })) as any,
          unavailable: [],
        }),
        snapshot: async (id) => {
          if (probe === 'pending' && id.startsWith('reg-')) return new Promise(() => {});
          if (probe === 'rejected' && id === 'reg-0') throw new Error('Snapshot unavailable');
          if (id.startsWith('reg-')) return roundThreeSearchSnapshot();
          throw new ViewerError('unknown_catalog', 'Unknown catalog', 404);
        },
      },
    }) as Promise<any>;
  }
  assert.partialDeepStrictEqual((await lookup(32)).result.structuredContent.error, { code: 'unknown_catalog', status: 404 });
  assert.partialDeepStrictEqual((await lookup(33)).result.structuredContent.error, { code: 'catalog_lookup_incomplete', status: 503 });
  assert.partialDeepStrictEqual((await lookup(2, 'rejected')).result.structuredContent.error, { code: 'catalog_lookup_incomplete', status: 503 });
  t.mock.method(AbortSignal, 'timeout', () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 5);
    return controller.signal;
  });
  assert.partialDeepStrictEqual((await lookup(1, 'pending')).result.structuredContent.error, { code: 'catalog_lookup_incomplete', status: 503 });
});

test('canonical lookup retries skip verified nonmatches but still verify hints', async () => {
  const catalog = roundFourFixtures().partial;
  const { bucket, registration } = await mountWriterCatalog('target', catalog);
  const wrong = await mountWriterCatalog('wrong', { ...catalog, id: 'urn:test:different' }, undefined, undefined, bucket);
  const service = new CloudflareEdgeCatalogService(new CloudflareR2ObjectStore({ bucket }), [
    ...Array.from({ length: 33 }, (_, i) => ({
      ...wrong.registration, id: `wrong-${i}`, catalogId: i === 0 ? catalog.id : 'urn:test:hint',
    })),
    registration,
  ], 'public', true);
  const lookup = () => handleMcpRequest({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'catalog_search', arguments: { catalogId: catalog.id, dataset: 'observations' } },
  }, {
    access: {} as any, store: service,
    searchEngine: {
      isConfigured: () => true,
      search: async (_request: unknown, options: any) => ({ status: 'succeeded', id: options.snapshot.id }),
    } as any,
  }) as Promise<any>;
  // The target is just outside the first cold scan, including the unverified hint probe.
  assert.equal((await lookup()).result.structuredContent.error?.status, 503);
  assert.equal((await lookup()).result.structuredContent.id, 'target');
});

test('local implicit search refuses colliding native source IDs', () => {
  const snapshot = roundThreeSearchSnapshot();
  snapshot.catalog.extensions = {};
  snapshot.catalog.datasets[0]!.alias = 'a/b';
  snapshot.catalog.datasets[1]!.alias = 'a--b';
  assert.throws(() => resolveEffectiveSearchSources(snapshot, 'local'), { code: 'invalid_search_config' });
});

test('public search policy requires a native key binding even when the writer retains an ordered key', () => {
  const catalog = roundFourFixtures().strippedKey;
  const definitions = catalog.extensions['urn:ddk:catalog:assembly'].datasetDefinitions;
  assert.ok(catalog.identities.some((identity: any) => identity.kind === 'key'));
  assert.ok(!definitions.observations.properties.some(({ name }: any) => name === 'member_key'));
  const snapshot = { ...roundThreeSearchSnapshot(), catalog, definitions };
  const evidence = buildCatalogMaps(snapshot, 'public').keyEvidence.get('observations');
  const allowed = new Set(['id', 'station_code']);
  const target = { dataset: 'observations' };
  assert.equal(resolveKeyDisclosure(evidence, target, allowed, 'member_key').pkDisclosed, false);
  for (const keyFields of [['id'], ['station_code', 'id'], ['unknown']]) {
    assert.equal(resolveKeyDisclosure(evidence, { ...target, keyFields }, allowed, 'member_key').pkDisclosed, false);
  }
  const bound = { ...target, keyFields: ['id', 'station_code'] };
  assert.equal(resolveKeyDisclosure(evidence, bound, allowed, 'member_key').pkDisclosed, true);
  assert.equal(resolveKeyDisclosure(evidence, target, null, undefined).pkDisclosed, true);
  assert.deepEqual(resolveKeyDisclosure(evidence, target, null, undefined).keyFields.map(({ name }) => name), bound.keyFields);
});

test('search policy applies provenance to hit excerpts and record fields', () => {
  const address = 'https://documents.example/file.pdf?q=open';
  const meta = validateCatalogMetadata(200, wireMetadata({
    preparedFields: { title: 'title', url: 'source_url', text: ['body', 'later'] },
    dateFields: [{ name: 'document_date', column: 'document_date' }],
  }));
  const columns = new Set(['id', 'title', 'body', 'source_url', 'document_date', 'count']);
  const target = { dataset: 'docs', allowSnippetFields: ['body'], snippetSourceFields: { body: ['body', 'private_note'], title: ['private_heading'] }, directTextFields: ['later'] };
  const record = { id: 'docs:secret', member_key: 'secret', source_id: 'docs',
    title: 'Private heading',
    record: { id: 'business', title: 'Private heading', body: 'Combined secret', count: { $number: '9007199254740993' } },
    values: { title: 'Private heading', body: 'Also combined' } };
  const paths = [...columns].map((field) => [{ field }]);
  for (const pkDisclosed of [true, false]) {
    const rawHit = { source_url: address, title: 'Private heading', display_truncated: true, snippet: { field: 'body', text: 'Combined secret' } };
    const hit = sanitizeSearchHit(rawHit, columns, target, pkDisclosed, undefined, meta);
    assert.deepEqual(hit.snippet, { redacted: true, text: '', highlights: [] });
    assert.equal(hit.title, undefined);
    assert.equal(hit.display_truncated, undefined);
    // The fallback label can itself be granted while another source supplies the text.
    const firstOnly = { ...target, snippetSourceFields: { body: ['body'], title: ['private_heading'] } };
    assert.deepEqual(sanitizeSearchHit(rawHit, columns, firstOnly, pkDisclosed, undefined, meta).snippet,
      { redacted: true, text: '', highlights: [] });
    const projected = sanitizeSearchRecord(record, 'docs', 'secret', columns, paths, target, pkDisclosed, [], undefined, meta);
    assert.deepEqual(projected[pkDisclosed ? 'record' : 'values'],
      { id: 'business', count: { $number: '9007199254740993' } });
    assert.equal((projected.values as any)?.body, undefined);
    assert.equal((projected.values as any)?.title, undefined);
    assert.equal(projected.title, undefined);
    assert.equal(Object.hasOwn(projected, 'id'), pkDisclosed);
  }
  assert.deepEqual(sanitizeSearchHit({
    source_url: address, snippet: { field: 'title', text: 'Title excerpt', page: 2, url: address + '#page=2&secret=1' },
  }, new Set([...columns, 'private_note', 'private_heading', 'later']), target, true, undefined, meta).snippet,
  { field: 'title', text: 'Title excerpt' });
  const urlTarget = { ...target, sourceUrlField: 'body_url' };
  assert.equal(sanitizeSearchHit({ url: address, source_url: address }, columns, urlTarget, true, undefined, meta).source_url, undefined);
  assert.equal(sanitizeSearchHit({ url: address, source_url: address }, columns, urlTarget, true, undefined, meta).url, undefined);
  assert.equal(sanitizeSearchHit({ url: address, source_url: address }, new Set(['body_url']), urlTarget, true, undefined, meta).source_url, address);
  assert.equal(sanitizeSearchHit({ url: address, source_url: address }, new Set(['body_url']), urlTarget, true, undefined, meta).url, address);
  const urlRecord = {
    ...record,
    url: address,
    source_url: address,
    record: { ...record.record, source_url: address },
    values: { ...record.values, source_url: address },
  };
  for (const pkDisclosed of [true, false]) {
    const redactedRec = sanitizeSearchRecord(urlRecord, 'docs', 'secret', columns, paths, urlTarget, pkDisclosed, [], undefined, meta);
    assert.equal(redactedRec.url, undefined);
    assert.equal(redactedRec.source_url, undefined);
    assert.equal((redactedRec.record as any)?.source_url, undefined);
    assert.equal((redactedRec.values as any)?.source_url, undefined);
    const allowedRec = sanitizeSearchRecord(
      urlRecord, 'docs', 'secret', new Set([...columns, 'body_url']), paths, urlTarget, pkDisclosed, [], undefined, meta,
    );
    assert.equal(allowedRec.url, address);
    assert.equal(allowedRec.source_url, address);
    assert.equal((allowedRec[pkDisclosed ? 'record' : 'values'] as any)?.source_url, address);
    if (pkDisclosed) assert.equal((allowedRec.values as any)?.source_url, address);
  }
  const display = { title: 'Title', url: address, display_truncated: false };
  const both = new Set([...columns, 'private_heading']);
  assert.equal(sanitizeSearchHit(display, both, target, true, undefined, meta).display_truncated, false);
  assert.equal(sanitizeSearchHit(display, both, urlTarget, true, undefined, meta).display_truncated, undefined);
  assert.equal(sanitizeSearchHit(display, new Set([...both, 'body_url']), urlTarget, true, undefined, meta).display_truncated, false);
  both.delete('source_url');
  assert.equal(sanitizeSearchHit(display, both, target, true, undefined, meta).display_truncated, undefined);
  assert.doesNotThrow(() => validatePredicatesAgainstAllowed({ date_field: 'document_date', date_from: '2026-01-01' }, columns, meta));
  assert.doesNotThrow(() => validatePredicatesAgainstAllowed({ date_field: 'document_date', sort: 'recency' }, columns, meta));
  assert.throws(() => validatePredicatesAgainstAllowed({ sort: 'recency' }, columns, meta));
});

test('public record lookup parses large integer values losslessly and admits a named range without a default', async () => {
  const snapshot = roundThreeSearchSnapshot();
  const assembly = (snapshot.catalog.extensions as any)['urn:ddk:catalog:assembly'];
  snapshot.definitions.docs!.properties!.push({ name: 'id' }, { name: 'count' }, { name: 'body' });
  assembly.disclosedDefinitionPaths.docs.push(...['id', 'count', 'body'].map((field) => [{ field }]));
  const revision = 'a'.repeat(64);
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/v1/catalogs') return Response.json(wireMetadata({
        dateFields: [{ name: 'document_date', column: 'shown_date' }],
      }));
      if (path === '/v1/search') {
        assert.equal(JSON.parse(String(init?.body)).date_field, 'document_date');
        return Response.json({ request: JSON.parse(String(init?.body)), configVersion: revision, results: [] });
      }
      assert.equal(new URL(String(url)).searchParams.get('configVersion'), revision);
      return new Response(`{"source_id":"primary","id":"primary:secret","member_key":"secret","configVersion":"${revision}","record":{"id":"business","count":9007199254740993,"body":"indexed private text"}}`);
    },
  });
  const record = await client.record('primary:secret', { snapshot });
  assert.deepEqual(record.values, { id: 'business', count: { $number: '9007199254740993' } });
  assert.equal(record.id, undefined);
  assert.equal(record.record, undefined);
  await client.search({ dataset: 'docs', date_field: 'document_date', date_to: '2026-01-01' }, { snapshot });
});

test('Viewer and Python agree one byte below and above the ontology work limit', async () => {
  for (const [index, { catalog, padding, python }] of roundFourFixtures().ontologyBudget.entries()) {
    catalog.concepts[0].description = 'é'.repeat(Math.floor(padding / 2)) + 'x'.repeat(padding % 2);
    const snap = {
      ...roundThreeSearchSnapshot(), catalog, title: 'Unicode budget fixture',
      identity: { catalogSha256: 'a'.repeat(64), lockSha256: 'b'.repeat(64), reportSha256: 'c'.repeat(64) },
    };
    const reply = await handleMcpRequest({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'catalog_ontology', arguments: { concept: 'no-matching-concept' } },
    }, {
      access: {} as any,
      store: {
        list: async () => ({ catalogs: [{ id: snap.id }] as any, unavailable: [] }),
        snapshot: async () => snap,
      },
    }) as any;
    if (index === 0) {
      assert.equal(python, 'ok');
      assert.deepEqual(reply.result.structuredContent.concepts, []);
    } else {
      assert.equal(python, 'CATALOG-MCP-RESULT-BUDGET');
      assert.equal(reply.result.structuredContent.error.code, 'result_budget');
    }
  }
});

test('Viewer and Python charge a large exact numeric edition at the input budget boundary', async () => {
  for (const [index, { catalogText, padding, python }] of roundFourFixtures().ontologyNumericInputBudget.entries()) {
    const catalog = parseMetadata(catalogText);
    catalog.concepts[0].description = 'é'.repeat(Math.floor(padding / 2)) + 'x'.repeat(padding % 2);
    const { catalogService } = await mountWriterCatalog('numeric-budget', catalog);
    const reply = await handleMcpRequest({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'catalog_ontology', arguments: { concept: 'no-matching-concept' } },
    }, { access: {} as any, store: catalogService }) as any;
    if (index === 0) {
      assert.equal(python, 'ok');
      assert.deepEqual(reply.result.structuredContent.concepts, []);
    } else {
      assert.equal(python, 'CATALOG-MCP-RESULT-BUDGET');
      assert.equal(reply.result.structuredContent.error.code, 'result_budget');
    }
  }
});

test('local implicit search sources enable Edge capability and dispatch', async () => {
  const catalog = { ...roundFourFixtures().partial, audience: 'local' };
  const { bucket, registration, searchEngine } = await mountWriterCatalog('local-implicit', catalog);
  const service = new CloudflareEdgeCatalogService(
    new CloudflareR2ObjectStore({ bucket }), [{ ...registration, searchSourceMap: undefined }], 'local', true,
  );
  const snapshot = await service.snapshot('local-implicit');
  assert.equal(snapshot.capabilities.search, true);
  assert.ok(resolveEffectiveSearchSources(snapshot, 'local').targets.has('observations'));
  assert.equal(resolveEffectiveSearchSources(snapshot, 'public').targets.size, 0);
  assert.equal((await searchEngine!.search({ dataset: 'observations' }, { snapshot })).status, 'succeeded');
});

test('a restricted record retains the metadata from its own successful refresh', async (t) => {
  const snapshot = roundThreeSearchSnapshot();
  const assembly = (snapshot.catalog.extensions as any)['urn:ddk:catalog:assembly'];
  snapshot.definitions.docs!.properties!.push({ name: 'body', logicalType: 'string' });
  assembly.disclosedDefinitionPaths.docs.push([{ field: 'body' }]);
  let finishFailure!: (response: Response) => void;
  const failedRefresh = new Promise<Response>((resolve) => { finishFailure = resolve; });
  let refreshes = 0;
  let records = 0;
  const revision = 'a'.repeat(64);
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/catalogs') {
        if (++refreshes === 1) return failedRefresh;
        return Response.json(wireMetadata());
      }
      records++;
      assert.equal(url.searchParams.get('configVersion'), revision);
      return Response.json({
        configVersion: revision, source_id: 'primary', id: 'primary:key', member_key: 'key',
        record: { body: 'Private combined text' },
      });
    },
  });
  const catalogs = client.catalogs.bind(client);
  const failed = assert.rejects(catalogs(), { code: 'search_unavailable' });
  t.mock.method(client, 'catalogs', async () => {
    const meta = await catalogs();
    finishFailure(new Response(null, { status: 503 }));
    await failed;
    return meta;
  });
  assert.deepEqual((await client.record('primary:key', { snapshot })).values, {});
  assert.equal(records, 1);

  const unavailable = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async (input) => {
      assert.equal(new URL(String(input)).pathname, '/v1/catalogs');
      return new Response(null, { status: 503 });
    },
  });
  await assert.rejects(unavailable.record('primary:key', { snapshot }), { code: 'search_unavailable' });
});

test('malformed filters are refused before search or facet transport', async () => {
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async () => assert.fail('Malformed filters reached the search service'),
  });
  for (const filters of ['bad', [], 5, null]) {
    for (const method of ['search', 'facets'] as const) {
      await assert.rejects(client[method]({ filters } as any, { snapshot: roundThreeSearchSnapshot() }),
        { code: 'invalid_search_request', status: 400 });
    }
  }
});

test('keyEncoding="at" and sourceUrlField validate, merge, decode compound locators, and enforce disclosure', async () => {
  const fields = [{ name: 'document_number' }, { name: 'publication_date' }];
  assert.deepEqual(decodeSereneDbMemberKey('2026-24227@2026-11-30', fields, 'at'), {
    document_number: '2026-24227',
    publication_date: '2026-11-30',
  });
  assert.deepEqual(decodeSereneDbMemberKey('a@b@c', fields, 'at'), { member_key: 'a@b@c' });

  const parsed = parseSearchSourceTarget({
    dataset: 'federal-register-document-bodies',
    keyFields: ['document_number', 'publication_date'],
    keyEncoding: 'at',
    sourceUrlField: ' body_url ',
    snippetSourceFields: { body: ['body_text'] },
  });
  assert.deepEqual(parsed, {
    dataset: 'federal-register-document-bodies',
    keyFields: ['document_number', 'publication_date'],
    keyEncoding: 'at',
    sourceUrlField: 'body_url',
    snippetSourceFields: { body: ['body_text'] },
  });
  assert.equal(parseSearchSourceTarget({ dataset: 'docs', sourceUrlField: '   ' }), undefined);
  assert.equal(parseSearchSourceTarget({ dataset: 'docs', keyEncoding: 'slash' as any }), undefined);

  // Conflicting sourceUrlField between catalog extension and registration map fails closed.
  const baseCatalog = {
    datasets: [{ id: 'urn:ddk:dataset:fr', alias: 'federal-register-document-bodies' }],
    extensions: {
      'urn:ddk:search:source-map': {
        federal_register_bodies: {
          dataset: 'federal-register-document-bodies',
          keyFields: ['document_number', 'publication_date'],
          keyEncoding: 'at',
          sourceUrlField: 'body_url',
        },
      },
    },
  } as any;
  assert.equal(
    resolveSearchSources(baseCatalog, {
      federal_register_bodies: { dataset: 'federal-register-document-bodies', sourceUrlField: 'other_url' },
    }).conflict,
    'federal_register_bodies',
  );
  const merged = resolveSearchSources(baseCatalog, {
    federal_register_bodies: { dataset: 'federal-register-document-bodies', snippetSourceFields: { body: ['body_text'] } },
  });
  assert.equal(merged.conflict, undefined);
  assert.equal(merged.targets.get('federal_register_bodies')?.sourceUrlField, 'body_url');
  assert.equal(merged.targets.get('federal_register_bodies')?.keyEncoding, 'at');

  // End-to-end public search emits decoded @-delimited locator and gates source_url/url on sourceUrlField.
  const snapshot = structuredClone(roundThreeSearchSnapshot());
  snapshot.catalog.datasets = [{
    ...snapshot.catalog.datasets[0]!,
    id: 'urn:ddk:dataset:fr-bodies',
    alias: 'federal-register-document-bodies',
  }];
  snapshot.catalog.identities = [{
    dataset: 'federal-register-document-bodies',
    kind: 'key',
    scope: 'dataset',
    meaning: 'Federal Register document number and publication date',
    fields: [
      { virtual: false, physicalType: 'VARCHAR', path: [{ field: 'document_number' }] },
      { virtual: false, physicalType: 'DATE', path: [{ field: 'publication_date' }] },
    ],
  }];
  snapshot.definitions = {
    'federal-register-document-bodies': {
      name: 'federal-register-document-bodies',
      properties: [
        { name: 'document_number', logicalType: 'string', primaryKey: true, primaryKeyPosition: 1 },
        { name: 'publication_date', logicalType: 'date', primaryKey: true, primaryKeyPosition: 2 },
        { name: 'body_url', logicalType: 'string' },
        { name: 'body_text', logicalType: 'string' },
      ],
    },
  };
  (snapshot.catalog.extensions as any)['urn:ddk:catalog:assembly'] = {
    datasetDefinitions: snapshot.definitions,
    disclosedDefinitionPaths: {
      'federal-register-document-bodies': [
        [{ field: 'document_number' }],
        [{ field: 'publication_date' }],
        [{ field: 'body_url' }],
        [{ field: 'body_text' }],
      ],
    },
  };
  snapshot.searchSourceMap = {
    federal_register_bodies: {
      dataset: 'federal-register-document-bodies',
      keyFields: ['document_number', 'publication_date'],
      keyEncoding: 'at',
      sourceUrlField: 'body_url',
      snippetSourceFields: { body: ['body_text'] },
    },
  };
  const docUrl = 'https://www.federalregister.gov/documents/full_text/xml/2026/11/30/2026-24227.xml';
  const revision = 'b'.repeat(64);
  const client = new SereneDbSearchClient({
    baseUrl: 'https://search.example',
    fetchImpl: async (input, init) => {
      if (new URL(String(input)).pathname === '/v1/catalogs') {
        return Response.json(wireMetadata({
          configVersion: revision,
          preparedFields: { title: null, url: 'source_url', text: ['body'], date_default: null },
          dateFields: [],
        }));
      }
      return Response.json({
        configVersion: revision,
        request: JSON.parse(String(init?.body)),
        results: [{
          id: 'federal_register_bodies:2026-24227@2026-11-30',
          source_id: 'federal_register_bodies',
          member_key: '2026-24227@2026-11-30',
          source_url: docUrl,
          url: docUrl,
          snippet: { field: 'body', text: 'classification and other compliance pathways' },
        }],
      });
    },
  });
  const disclosed = await client.search({ query: 'compliance pathways' }, { snapshot, audience: 'public' });
  const hit = (disclosed.results as any[])[0]!;
  assert.deepEqual(hit.locator.primaryKey, {
    document_number: '2026-24227',
    publication_date: '2026-11-30',
  });
  assert.equal(hit.source_url, docUrl);
  assert.equal(hit.url, docUrl);
  assert.deepEqual(hit.snippet, { field: 'body', text: 'classification and other compliance pathways' });

  // Withholding body_url redacts source_url/url while keeping disclosed @-key locator intact.
  (snapshot.catalog.extensions as any)['urn:ddk:catalog:assembly'].disclosedDefinitionPaths[
    'federal-register-document-bodies'
  ] = [
    [{ field: 'document_number' }],
    [{ field: 'publication_date' }],
    [{ field: 'body_text' }],
  ];
  const withheld = await client.search({ query: 'compliance pathways' }, { snapshot, audience: 'public' });
  const withheldHit = (withheld.results as any[])[0]!;
  assert.equal(withheldHit.source_url, undefined);
  assert.equal(withheldHit.url, undefined);
  assert.deepEqual(withheldHit.locator.primaryKey, {
    document_number: '2026-24227',
    publication_date: '2026-11-30',
  });
});

test('parseCloudflareRegistrations validates searchCollection, keeps 4 live catalogs resident, and loads SpicyEntities remote pointer', async () => {
  const validRegs = parseCloudflareRegistrations({
    DDK_CATALOG_REGISTRATIONS: JSON.stringify([
      {
        id: 'congressional-tech',
        prefix: '',
        pointerKey: 'ddk-catalogs/congressional-tech/current.json',
        searchCollection: 'ct',
      },
      {
        id: 'spicy-regs',
        prefix: '',
        pointerKey: 'ddk-catalogs/spicy-regs/current.json',
        searchCollection: 'federal_register',
      },
      {
        id: 'civictechdc',
        prefix: '',
        pointerKey: 'ddk-catalogs/civictechdc/current.json',
      },
      createSpicyEntitiesRegistration(),
    ]),
  });
  assert.equal(validRegs.length, 4);
  assert.equal(validRegs[0]!.searchCollection, 'ct');
  assert.equal(validRegs[1]!.searchCollection, 'federal_register');
  assert.equal(validRegs[2]!.searchCollection, undefined);
  assert.equal(validRegs[3]!.searchCollection, 'spicy_entities');

  for (const badCollection of ['', 'all', 'default', 'CT', '1bad', 'ct; DROP TABLE x', 'ct/sub', 'a'.repeat(45), 'ct\n', 123]) {
    assert.throws(
      () =>
        parseCloudflareRegistrations({
          DDK_CATALOG_REGISTRATIONS: JSON.stringify([
            {
              id: 'bad',
              prefix: '',
              pointerKey: 'ddk/current.json',
              searchCollection: badCollection,
            },
          ]),
        }),
      (err: any) => err instanceof EdgeViewerError && err.code === 'invalid_config' && err.status === 500,
      `Expected invalid_config for searchCollection=${JSON.stringify(badCollection)}`,
    );
  }

  // Mount 4 catalogs including a realistic SpicyEntities remote-pointer bundle (organizations, entity-labels, people)
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  const baseCat = JSON.parse(readFileSync(resolve(wsDir, 'catalog.ddk.json'), 'utf8'));
  const baseLock = JSON.parse(readFileSync(resolve(wsDir, 'catalog.lock.json'), 'utf8'));
  const repBytes = new Uint8Array(readFileSync(resolve(wsDir, 'catalog.report.json')));
  const repSha = await sha256HexWeb(repBytes);
  const enc = new TextEncoder();

  const buildRemotePointerCatalog = async (
    slug: string,
    catalogObj: any,
  ): Promise<Map<string, Uint8Array>> => {
    const files = new Map<string, Uint8Array>();
    const catBytes = enc.encode(JSON.stringify(catalogObj));
    const catSha = await sha256HexWeb(catBytes);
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
    const lockSha = await sha256HexWeb(lockBytes);
    const manifestObj = {
      schema_version: 'ddk-release-manifest-v1',
      catalog_artifacts: [
        { name: 'catalog.lock.json', remote_key: `releases/${slug}/catalog.lock.json`, sha256: lockSha },
        { name: 'catalog.ddk.json', remote_key: `releases/${slug}/catalog.ddk.json`, sha256: catSha },
        { name: 'catalog.report.json', remote_key: `releases/${slug}/catalog.report.json`, sha256: repSha },
      ],
    };
    const manifestBytes = enc.encode(JSON.stringify(manifestObj));
    const manifestSha = await sha256HexWeb(manifestBytes);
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
    files.set(`ddk-catalogs/${slug}/current.json`, pointerBytes);
    files.set(`releases/${slug}/release.manifest.json`, manifestBytes);
    files.set(`releases/${slug}/catalog.lock.json`, lockBytes);
    files.set(`releases/${slug}/catalog.ddk.json`, catBytes);
    files.set(`releases/${slug}/catalog.report.json`, repBytes);
    return files;
  };

  const seCat = structuredClone(baseCat);
  seCat.id = 'urn:spicyentities:catalog:public';
  seCat.datasets = [
    { id: 'urn:spicyentities:ds:organizations', alias: 'organizations', title: 'Organizations', definition: { contractId: 'c1', version: '1', object: 'organizations', source: { uri: 'u1', sha256: 'a'.repeat(64) } } },
    { id: 'urn:spicyentities:ds:entity-labels', alias: 'entity-labels', title: 'Entity labels', definition: { contractId: 'c2', version: '1', object: 'entity-labels', source: { uri: 'u2', sha256: 'b'.repeat(64) } } },
    { id: 'urn:spicyentities:ds:people', alias: 'people', title: 'People', definition: { contractId: 'c3', version: '1', object: 'people', source: { uri: 'u3', sha256: 'c'.repeat(64) } } },
  ];
  seCat.versions = [];
  seCat.representations = [];
  seCat.releases = [];
  seCat.selections = [];
  seCat.identities = [
    { dataset: 'organizations', kind: 'key', scope: 'all', meaning: 'org pk', fields: [{ path: [{ field: 'org_id' }], virtual: false, physicalType: 'VARCHAR' }] },
    {
      dataset: 'entity-labels',
      kind: 'key',
      scope: 'all',
      meaning: 'label pk',
      fields: [
        { path: [{ field: 'entity_id' }], virtual: false, physicalType: 'VARCHAR' },
        { path: [{ field: 'label_kind' }], virtual: false, physicalType: 'VARCHAR' },
        { path: [{ field: 'label' }], virtual: false, physicalType: 'VARCHAR' },
        { path: [{ field: 'tenure' }], virtual: false, physicalType: 'VARCHAR' },
      ],
    },
    { dataset: 'people', kind: 'key', scope: 'all', meaning: 'person pk', fields: [{ path: [{ field: 'person_id' }], virtual: false, physicalType: 'VARCHAR' }] },
  ];
  seCat.extensions['urn:ddk:catalog:assembly'] = {
    datasetDefinitions: {
      organizations: {
        name: 'organizations',
        properties: [
          { name: 'org_id', logicalType: 'string', physicalType: 'VARCHAR' },
          { name: 'canonical_name', logicalType: 'string', physicalType: 'VARCHAR' },
        ],
      },
      'entity-labels': {
        name: 'entity-labels',
        properties: [
          { name: 'entity_id', logicalType: 'string', physicalType: 'VARCHAR' },
          { name: 'label_kind', logicalType: 'string', physicalType: 'VARCHAR' },
          { name: 'label', logicalType: 'string', physicalType: 'VARCHAR' },
          { name: 'tenure', logicalType: 'string', physicalType: 'VARCHAR' },
        ],
      },
      people: {
        name: 'people',
        properties: [
          { name: 'person_id', logicalType: 'string', physicalType: 'VARCHAR' },
          { name: 'canonical_name', logicalType: 'string', physicalType: 'VARCHAR' },
        ],
      },
    },
    disclosedDefinitionPaths: {
      organizations: [[{ field: 'org_id' }], [{ field: 'canonical_name' }]],
      'entity-labels': [[{ field: 'entity_id' }], [{ field: 'label_kind' }], [{ field: 'label' }], [{ field: 'tenure' }]],
      people: [[{ field: 'person_id' }], [{ field: 'canonical_name' }]],
    },
  };

  const allFiles = new Map<string, Uint8Array>();
  for (const [slug, catObj] of [
    ['congressional-tech', { ...structuredClone(baseCat), id: 'urn:ct:catalog' }],
    ['spicy-regs', { ...structuredClone(baseCat), id: 'urn:sr:catalog' }],
    ['civictechdc', { ...structuredClone(baseCat), id: 'urn:cdc:catalog' }],
    ['spicyentities', seCat],
  ] as const) {
    for (const [k, v] of await buildRemotePointerCatalog(slug, catObj)) {
      allFiles.set(k, v);
    }
  }

  const seReg = createSpicyEntitiesRegistration({ publicBaseUrl: 'https://r2-mock.example.org' });
  const container = createPlatformContainer({
    provider: 'cloudflare',
    env: {
      DDK_SERENEDB_URL: 'https://spicyengine.example.org',
      DDK_R2_PUBLIC_URL: 'https://r2-mock.example.org',
    },
    registrations: [
      {
        id: 'congressional-tech',
        prefix: '',
        publicBaseUrl: 'https://r2-mock.example.org',
        pointerKey: 'ddk-catalogs/congressional-tech/current.json',
        searchCollection: 'ct',
        searchSourceMap: { 'archive-documents': 'observations' },
      },
      {
        id: 'spicy-regs',
        prefix: '',
        publicBaseUrl: 'https://r2-mock.example.org',
        pointerKey: 'ddk-catalogs/spicy-regs/current.json',
        searchCollection: 'federal_register',
        searchSourceMap: { federal_register_bodies: 'observations' },
      },
      {
        id: 'civictechdc',
        prefix: '',
        publicBaseUrl: 'https://r2-mock.example.org',
        pointerKey: 'ddk-catalogs/civictechdc/current.json',
      },
      seReg,
    ],
    fetchImpl: async (input) => {
      const key = new URL(String(input)).pathname.replace(/^\/+/, '');
      const bytes = allFiles.get(key);
      return bytes
        ? new Response(bytes as unknown as BodyInit, { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('missing', { status: 404 });
    },
  });

  const snapCt = await container.catalogService.snapshot('congressional-tech');
  const snapSr = await container.catalogService.snapshot('spicy-regs');
  const snapCdc = await container.catalogService.snapshot('civictechdc');
  const snapSe = await container.catalogService.snapshot('spicyentities');

  // All 4 live catalogs stay resident without cache eviction (EDGE_PARSED_CATALOGS = 6)
  const listing = await container.catalogService.list();
  assert.deepEqual(
    listing.catalogs.map((c: any) => [c.id, c.admission]),
    [
      ['congressional-tech', 'admitted'],
      ['spicy-regs', 'admitted'],
      ['civictechdc', 'admitted'],
      ['spicyentities', 'admitted'],
    ],
  );
  assert.equal(snapCt.searchCollection, 'ct');
  assert.equal(snapSr.searchCollection, 'federal_register');
  assert.equal(snapCdc.searchCollection, undefined);
  assert.equal(snapSe.searchCollection, 'spicy_entities');
  assert.equal(snapSe.capabilities.search, true);
  assert.deepEqual(Object.keys(snapSe.searchSourceMap ?? {}).sort(), ['entity_labels', 'organizations', 'people']);
  assert.equal((snapSe.searchSourceMap?.entity_labels as any)?.keyEncoding, 'at');
  assert.deepEqual((snapSe.searchSourceMap?.organizations as any)?.snippetSourceFields, { title: ['canonical_name'] });
  assert.deepEqual((snapSe.searchSourceMap?.entity_labels as any)?.snippetSourceFields, { title: ['label'] });
  assert.deepEqual((snapSe.searchSourceMap?.people as any)?.snippetSourceFields, { title: ['canonical_name'] });
});

test('per-source searchCollection inside searchSourceMap validates syntax/reserved names, detects conflicts, and preserves single DDK_SERENEDB_URL', async () => {
  // 1) parseSearchSourceTarget accepts valid collection names and rejects reserved/malformed names
  assert.deepEqual(
    parseSearchSourceTarget({
      dataset: 'fcc-filings',
      searchCollection: 'fcc_filings',
      keyFields: ['filing_id'],
      keyEncoding: 'raw',
    }),
    {
      dataset: 'fcc-filings',
      searchCollection: 'fcc_filings',
      keyFields: ['filing_id'],
      keyEncoding: 'raw',
    },
  );
  assert.equal(
    parseSearchSourceTarget({ dataset: 'fcc-filings', searchCollection: 'a'.repeat(44) })?.searchCollection,
    'a'.repeat(44),
  );
  for (const bad of ['all', 'default', '', 'FCC_FILINGS', '1bad', ' fcc_filings ', 'fcc_filings\n', 'a'.repeat(45), null, 123]) {
    assert.equal(
      parseSearchSourceTarget({ dataset: 'fcc-filings', searchCollection: bad as any }),
      undefined,
      `Expected parseSearchSourceTarget to reject searchCollection=${JSON.stringify(bad)}`,
    );
  }

  // 2) resolveSearchSources merges non-conflicting searchCollection and fails closed on conflict
  const baseCatalog = {
    datasets: [
      { id: 'urn:ddk:ds:state-comments', alias: 'state-comments' },
      { id: 'urn:ddk:ds:fcc-filings', alias: 'fcc-filings' },
    ],
    extensions: {
      'urn:ddk:search:source-map': {
        state_comments: {
          dataset: 'state-comments',
          searchCollection: 'state_comments',
          keyFields: ['comment_id'],
          keyEncoding: 'raw',
        },
        fcc_filings: {
          dataset: 'fcc-filings',
          keyFields: ['filing_id'],
          keyEncoding: 'raw',
        },
      },
    },
  } as any;

  // Inherit searchCollection from catalog extension + adopt override from registration map
  const merged = resolveSearchSources(baseCatalog, {
    state_comments: { dataset: 'state-comments', directTextFields: ['comment_body'] },
    fcc_filings: { dataset: 'fcc-filings', searchCollection: 'fcc_filings', directTextFields: ['filing_text'] },
  });
  assert.equal(merged.conflict, undefined);
  assert.equal(merged.targets.get('state_comments')?.searchCollection, 'state_comments');
  assert.equal(merged.targets.get('fcc_filings')?.searchCollection, 'fcc_filings');

  // Matching declarations on both sides succeed
  const matching = resolveSearchSources(baseCatalog, {
    state_comments: { dataset: 'state-comments', searchCollection: 'state_comments' },
  });
  assert.equal(matching.conflict, undefined);
  assert.equal(matching.targets.get('state_comments')?.searchCollection, 'state_comments');

  // Conflicting searchCollection between catalog extension and registration map fails closed
  const conflicting = resolveSearchSources(baseCatalog, {
    state_comments: { dataset: 'state-comments', searchCollection: 'fcc_filings' },
  });
  assert.equal(conflicting.conflict, 'state_comments');
  assert.equal(conflicting.targets.size, 0);

  // Cross-map invalid/untrimmed searchCollection vs valid searchCollection fails closed in BOTH orders
  for (const badCol of [' fcc_filings ', 'default']) {
    // 1) Invalid in catalog extension, valid in registration map -> fail-closed conflict
    const badExtCatalog = {
      datasets: baseCatalog.datasets,
      extensions: {
        'urn:ddk:search:source-map': {
          fcc_filings: { dataset: 'fcc-filings', searchCollection: badCol },
        },
      },
    } as any;
    const extInvalidRes = resolveSearchSources(badExtCatalog, {
      fcc_filings: { dataset: 'fcc-filings', searchCollection: 'fcc_filings' },
    });
    assert.equal(extInvalidRes.conflict, 'fcc_filings', `Expected conflict for ext=${JSON.stringify(badCol)}`);
    assert.equal(extInvalidRes.targets.size, 0);

    // 2) Valid in catalog extension, invalid in registration map -> fail-closed conflict
    const validExtCatalog = {
      datasets: baseCatalog.datasets,
      extensions: {
        'urn:ddk:search:source-map': {
          fcc_filings: { dataset: 'fcc-filings', searchCollection: 'fcc_filings' },
        },
      },
    } as any;
    const regInvalidRes = resolveSearchSources(validExtCatalog, {
      fcc_filings: { dataset: 'fcc-filings', searchCollection: badCol },
    });
    assert.equal(regInvalidRes.conflict, 'fcc_filings', `Expected conflict for reg=${JSON.stringify(badCol)}`);
    assert.equal(regInvalidRes.targets.size, 0);
  }

  // Single-map invalid searchCollection still drops only that source without tainting valid siblings
  const singleMapBadCatalog = {
    datasets: baseCatalog.datasets,
    extensions: {
      'urn:ddk:search:source-map': {
        state_comments: { dataset: 'state-comments', searchCollection: 'state_comments' },
        fcc_filings: { dataset: 'fcc-filings', searchCollection: 'default' },
      },
    },
  } as any;
  const singleMapRes = resolveSearchSources(singleMapBadCatalog);
  assert.equal(singleMapRes.conflict, undefined);
  assert.deepEqual([...singleMapRes.targets.keys()], ['state_comments']);

  // 3) parseCloudflareRegistrations validates per-source searchCollection and rejects reserved/invalid names
  for (const bad of ['all', 'default', 'UPPER', 'bad;col', '']) {
    assert.throws(
      () =>
        parseCloudflareRegistrations({
          DDK_CATALOG_REGISTRATIONS: JSON.stringify([
            {
              id: 'spicyregs',
              prefix: '',
              pointerKey: 'ddk-catalogs/spicyregs/current.json',
              searchSourceMap: {
                fcc_filings: { dataset: 'fcc-filings', searchCollection: bad },
              },
            },
          ]),
        }),
      (err: any) => err instanceof EdgeViewerError && err.code === 'invalid_config' && err.status === 500,
      `Expected invalid_config for per-source searchCollection=${JSON.stringify(bad)}`,
    );
  }

  const parsedRegs = parseCloudflareRegistrations({
    DDK_CATALOG_REGISTRATIONS: JSON.stringify([
      {
        id: 'spicyregs',
        prefix: '',
        pointerKey: 'ddk-catalogs/spicyregs/current.json',
        searchCollection: 'state_comments',
        searchSourceMap: {
          state_comments: { dataset: 'state-comments', keyFields: ['comment_id'], keyEncoding: 'raw' },
          fcc_filings: {
            dataset: 'fcc-filings',
            searchCollection: 'fcc_filings',
            keyFields: ['filing_id'],
            keyEncoding: 'raw',
          },
        },
      },
    ]),
  });
  assert.equal(parsedRegs[0]!.searchCollection, 'state_comments');
  assert.equal((parsedRegs[0]!.searchSourceMap?.state_comments as any)?.searchCollection, undefined);
  assert.equal((parsedRegs[0]!.searchSourceMap?.fcc_filings as any)?.searchCollection, 'fcc_filings');

  // Conflicting snapshot searchSourceMap override rejects search/facets/record with 500 invalid_search_config
  const conflictSnap = structuredClone(roundThreeSearchSnapshot());
  conflictSnap.catalog.extensions!['urn:ddk:search:source-map'] = {
    primary: { dataset: 'docs', searchCollection: 'col_a', keyFields: ['part', 'sub'] },
  };
  conflictSnap.searchSourceMap = {
    primary: { dataset: 'docs', searchCollection: 'col_b', keyFields: ['part', 'sub'] },
  };
  const client = new SereneDbSearchClient({
    baseUrl: 'https://spicyengine.example.org',
    fetchImpl: async () => assert.fail('Conflicting searchCollection must fail before transport'),
  });
  await assert.rejects(
    () => client.search({ dataset: 'docs', query: 'x' }, { snapshot: conflictSnap }),
    { code: 'invalid_search_config', status: 500 },
  );
  await assert.rejects(
    () => client.facets({ dataset: 'docs' }, { snapshot: conflictSnap }),
    { code: 'invalid_search_config', status: 500 },
  );
  await assert.rejects(
    () => client.record('primary:a:b', { snapshot: conflictSnap }),
    { code: 'invalid_search_config', status: 500 },
  );
});
