import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { exactObjectEntries, exactObjectField } from '../../src/domain/exact';
import type { CatalogSnapshot } from '../../src/domain/types';
import { GET as catalogByIdGet } from '../../src/pages/api/catalogs/[id]';
import { GET as icebergGet } from '../../src/pages/api/iceberg/[...path]';
import { handleMcpRequest } from '../../src/pages/api/mcp';
import { POST as searchPost } from '../../src/pages/api/search';
import {
  CloudflareR2ObjectStore,
  EdgeViewerError,
  sha256HexWeb,
} from '../../src/server/cloudflare-platform';
import {
  createPlatformContainer,
  resolveRequestContainer,
  setTestPlatformContainer,
} from '../../src/server/container';
import { queryRemoteParquetShards } from '../../src/server/hyparquet-shards';
import { DigitalOceanDropletSearchHost } from '../../src/server/digitalocean-host';
import { fixturePins } from '../../src/server/fixture-pins';
import type { CloudflareR2BucketLike } from '../../src/server/ports';
import {
  decodeSereneDbMemberKey,
  normalizeSereneDbSourceId,
  SearchServiceError,
  SereneDbSearchClient,
} from '../../src/server/serenedb-search';

const VIEWER_ROOT = fileURLToPath(new URL('../..', import.meta.url));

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
  const watershedPin = fixturePins.find((p) => p.id === 'watershed')!;
  const wsDir = resolve(VIEWER_ROOT, 'fixtures/watershed');
  for (const name of ['catalog.lock.json', 'catalog.ddk.json', 'catalog.report.json']) {
    const bytes = new Uint8Array(readFileSync(resolve(wsDir, name)));
    const digest = await sha256HexWeb(bytes);
    bucket.put(`watershed/${name}`, bytes, `"${digest.slice(0, 16)}"`, 'application/json');
  }
  const membersBytes = new Uint8Array(
    readFileSync(resolve(VIEWER_ROOT, 'fixtures/congress-data/members.parquet')),
  );
  bucket.put('watershed/data/members.parquet', membersBytes, '"etag-v1"', 'application/vnd.apache.parquet');

  const container = createPlatformContainer({
    env: {
      DDK_R2_BUCKET: bucket,
      DDK_SERENEDB_URL: 'https://serenedb-droplet.example.org',
      DDK_CATALOG_REGISTRATIONS: JSON.stringify([
        {
          id: 'watershed',
          prefix: 'watershed',
          lockSha256: watershedPin.lockSha256,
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
  assert.equal(snapshot.capabilities.search, true);

  const page = (await container.catalogService.read({
    catalogId: 'watershed',
    r2Key: 'watershed/data/members.parquet',
    limit: 2,
    offset: 0,
  })) as any;
  assert.equal(page.rows.length, 2);
  assert.ok(page.totalRows >= 2);
  assert.ok(bucket.rangeReads.some((r) => r.key === 'watershed/data/members.parquet' && r.length !== undefined));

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
        return new Response(JSON.stringify({ configVersion: 'cv-fresh-2', sources: [] }), {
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
            configVersion: 'cv-fresh-2',
            hasMore: false,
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
                  chamber: 'House',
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
        'urn:ddk:catalog:assembly': {
          disclosedDefinitionPaths: {
            'legislative/bills': [[{ field: 'congress' }], [{ field: 'bill_slug' }], [{ field: 'chamber' }]],
          },
        },
      },
    },
    definitions: {
      'legislative/bills': {
        properties: [
          { name: 'congress', logicalType: 'integer', primaryKey: true, primaryKeyPosition: 1 },
          { name: 'bill_slug', logicalType: 'string', primaryKey: true, primaryKeyPosition: 2 },
          { name: 'chamber', logicalType: 'string' },
        ],
      },
    },
  } as unknown as CatalogSnapshot;

  const res = (await client.search(
    { query: 'clean water', dataset: 'legislative/bills' },
    { snapshot: mockSnapshot, audience: 'public' },
  )) as any;

  assert.equal(res.status, 'succeeded');
  assert.equal(res.configVersion, 'cv-fresh-2');
  assert.equal(seenRequests.length, 3); // 409 search -> /v1/catalogs -> 200 search
  const headers = seenRequests[0]!.init.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer super-secret-bearer-token-999');
  assert.equal(headers['cf-access-client-id'], 'cf-client-id-abc');
  assert.equal(headers['cf-access-client-secret'], 'cf-client-secret-xyz');
  assert.equal(seenRequests[0]!.init.redirect, 'error');

  // Verify undisclosed snippet & facet are scrubbed while compound PK locator is decoded
  const hit = res.results[0];
  assert.equal(hit.snippet.redacted, true);
  assert.equal(hit.snippet.text, '');
  assert.deepEqual(hit.facets, { chamber: 'House' });
  assert.deepEqual(hit.locator, {
    catalogId: 'spicycongress',
    dataset: 'legislative/bills',
    datasetId: 'urn:spicycongress:dataset:bills',
    primaryKey: { congress: 119, bill_slug: 'hr-42' },
    versionId: 'ver-bills-1',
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
        { id: 'watershed', prefix: 'watershed', lockSha256: lockSha },
      ]),
    },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          configVersion: 'cv-99',
          hasMore: false,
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
  } finally {
    setTestPlatformContainer(undefined);
  }
});

function buildMultiRowGroupInt64Parquet(): Uint8Array {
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
  const tmpDir = mkdtempSync(join(tmpdir(), 'ddk-cf-parquet-'));
  try {
    const outPath = join(tmpDir, 'multi_int64.parquet');
    execFileSync(
      pythonBin,
      [
        '-c',
        `import sys, pyarrow as pa, pyarrow.parquet as pq
rows = 30
tbl = pa.table({
  'big_id': pa.array([9007199254740993 + i for i in range(rows)], type=pa.int64()),
  'score': pa.array([1000 - i for i in range(rows)], type=pa.int64()),
  'secret_note': pa.array([f'internal-{i}' for i in range(rows)], type=pa.string()),
})
pq.write_table(tbl, sys.argv[1], row_group_size=10)`,
        outPath,
      ],
      { stdio: 'pipe' },
    );
    return new Uint8Array(readFileSync(outPath));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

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
  delete catalogDoc.extensions?.['urn:ddk:catalog:assembly']?.disclosedDefinitionPaths?.observations;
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
      { id: 'edge-parquet', prefix: 'edge-parquet', lockSha256: lockSha },
    ]),
  };

  // (c) Isolate container LRU reuse across resolveRequestContainer calls
  const c1 = await resolveRequestContainer({ runtime: { env } });
  const c2 = await resolveRequestContainer({ runtime: { env } });
  assert.equal(c1, c2);
  assert.equal(c1.provider, 'cloudflare');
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
