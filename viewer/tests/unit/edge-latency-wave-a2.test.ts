import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'jsonc-parser';
import { searchGraphWorker, type Bucket } from '../../search-server/serve';
import { isValidQueryVectorSpace } from '../../src/lib/search-params';
import { GET as searchGet, POST as search } from '../../src/pages/api/search';
import { POST as facets } from '../../src/pages/api/facets';
import { POST as passages } from '../../src/pages/api/passages';
import { CloudflareEdgeCatalogService } from '../../src/server/cloudflare-platform';
import { createPlatformContainer, setTestPlatformContainer } from '../../src/server/container';
import { ExactResolveClient, GraphQueryClient } from '../../src/server/graph-query';
import { withApi } from '../../src/server/http';
import { fetchIndex } from '../../src/server/index-fetch';
import { datasetKeyColumns, isCurrent, showsEveryColumn } from '../../src/server/index-match';
import type { ObjectByteStorePort } from '../../src/server/ports';
import { withheldDatasetColumns } from '../../src/server/read-disclosure';
import { ASSEMBLY, LIMITS, OUTPUT_SET } from '../../src/server/shared';

const catalogId = 'urn:harbor';
const rowSearchUrl = 'https://rows.example/harbor';
const table = {
  dataset: 'vessels',
  datasetId: 'urn:vessels',
  versionId: 'v1',
  key: ['id'],
  title: 'name',
  text: ['name'],
  columns: ['id', 'name'],
  live: false,
};
const v2 = {
  schema_version: 'ddk-search-graph-v2',
  catalog: catalogId,
  capabilities: ['sparse', 'facets', 'passages'],
  planes: { search: [table] },
};

test('one stable bucket per binding reuses completed metadata and isolates interleaved budgets', async () => {
  const reads: string[] = [];
  const raw: Bucket = {
    async get(key) {
      reads.push(key);
      return { json: async () => v2, arrayBuffer: async () => new ArrayBuffer(32) };
    },
    async head(key) {
      reads.push(key);
      return { size: 32 };
    },
  };
  const warm = new WeakMap<Bucket, ArrayBuffer[]>();
  const seen: Bucket[] = [];
  const sameEnv: boolean[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const worker = searchGraphWorker({
    async searchV2(bucket, _manifest, req, ctx) {
      seen.push(bucket);
      sameEnv.push(ctx.env.ROW_SEARCH_BUCKET === bucket);
      if (!warm.has(bucket)) {
        const data = [];
        for (const key of ['meta', 'centroids'])
          data.push(await (await bucket.get(key))!.arrayBuffer!());
        warm.set(bucket, data);
      }
      const count = Number(req.query);
      if (count === 121) await gate;
      for (let i = 0; i < count - 1; i++) await bucket.get('page');
      if (count === 120) release();
      if (count) await bucket.head!('size');
      return { degraded: !req.dataset, subrequests: 0 };
    },
  });
  const ask = (count: number, scoped = true, bucket = raw) =>
    worker.fetch(
      new Request(rowSearchUrl + '/search', {
        method: 'POST',
        body: JSON.stringify({ query: String(count), ...(scoped ? { dataset: 'vessels' } : {}) }),
      }),
      { ROW_SEARCH_BUCKET: bucket },
      {},
    );
  assert.equal((await ask(0)).status, 200);
  assert.deepEqual(reads, ['harbor/current.json', 'meta', 'centroids']);
  assert.equal((await ask(0)).status, 200);
  assert.equal(seen.length, 2);
  assert.equal(seen[1], seen[0]);
  assert.equal(reads.length, 3);
  const [over, exact] = await Promise.all([ask(121), ask(120)]);
  assert.deepEqual([over.status, exact.status], [504, 200]);
  assert.deepEqual(await over.json(), { problem: 'interrupted' });
  assert.equal(reads.filter((key) => key === 'size').length, 2);
  const fanout = await ask(250, false);
  assert.equal(fanout.status, 200);
  assert.equal((await fanout.json()).degraded, true);
  assert.equal((await ask(251, false)).status, 504);
  assert.ok(seen.every((bucket) => bucket === seen[0]));
  assert.ok(sameEnv.every(Boolean));
  assert.equal(reads.filter((key) => key === 'centroids').length, 1);
  assert.equal((await ask(0, true, { ...raw })).status, 200);
  assert.notEqual(seen.at(-1), seen[0]);
  assert.deepEqual(reads.slice(-3), ['harbor/current.json', 'meta', 'centroids']);
  // Cold manifest + meta + centroids + 118 exceeds the same budget (120) by exactly one.
  const cold = { ...raw };
  assert.equal((await ask(118, true, cold)).status, 504);
  assert.equal((await ask(118, true, cold)).status, 200);
});

test('row search binds the private shard and encoder services and leaves its allowlist closed', () => {
  const config = (suffix: string) =>
    parse(
      readFileSync(
        new URL('../../search-server/wrangler' + suffix + '.jsonc', import.meta.url),
        'utf8',
      ),
    );
  const shard = config('.shard');
  assert.equal(shard.workers_dev, false);
  assert.equal(shard.keep_vars, true);
  assert.equal(shard.compatibility_date, '2026-11-17');
  assert.deepEqual(shard.placement, { region: 'aws:us-east-1' });
  assert.deepEqual(shard.limits, { cpu_ms: 5000, subrequests: 2000 });
  assert.deepEqual(shard.cache, { enabled: true, cross_version_cache: true });
  assert.deepEqual(shard.exports, {
    default: { type: 'worker', cache: { enabled: false } },
    CachedR2Meta: { type: 'worker', cache: { enabled: true } },
  });
  assert.equal(shard.upload_source_maps, true);
  assert.equal(shard.vars.MAX_SUBREQUESTS, '120');
  assert.equal(Object.hasOwn(shard.vars, 'SHARD_MANIFEST_ALLOWLIST_JSON'), false);
  assert.equal(config('').keep_vars, true);
  assert.equal(config('').compatibility_date, '2026-11-17');
  assert.deepEqual(config('').placement, { region: 'aws:us-east-1' });
  assert.deepEqual(config('').limits, { cpu_ms: 5000, subrequests: 2000 });
  assert.deepEqual(config('').cache, { enabled: true, cross_version_cache: true });
  assert.deepEqual(config('').exports, {
    default: { type: 'worker', cache: { enabled: false } },
    CachedR2Meta: { type: 'worker', cache: { enabled: true } },
    CachedQuery: { type: 'worker', cache: { enabled: true } },
  });
  assert.equal(config('').vars.MAX_SUBREQUESTS, '400');
  assert.equal(config('').vars.MAX_FANOUT_SUBREQUESTS, '1200');
  assert.equal(config('').vars.TITLES_SHARD_ENABLED, 'true');
  assert.equal(config('').vars.TITLES_SHARD_COUNT, '16');
  assert.equal(config('').vars.TITLES_SHARD_TIMEOUT_MS, '800');
  assert.equal(config('').vars.VPACK_CONTAINER_ENABLED, 'false');
  assert.equal(config('').vars.ENABLE_AI_RERANK, 'false');
  assert.equal(config('').vars.AI_RERANK_MODEL, '@cf/baai/bge-reranker-base');
  for (const folder of ['', 'query-encoder/', 'query-server/']) {
    const settings = parse(
      readFileSync(new URL('../../' + folder + 'wrangler.jsonc', import.meta.url), 'utf8'),
    );
    if (settings.vars) assert.equal(settings.keep_vars, true, folder);
  }
  assert.equal(shard.name, 'ddk-row-search-shard');
  assert.deepEqual(config('').services, [
    { binding: 'SHARD_WORKERS', service: shard.name },
    { binding: 'QUERY_ENCODER', service: 'ddk-query-encoder' },
    { binding: 'VPACK_CONTAINER', service: 'ddk-vpack-container' },
    ...Array.from({ length: 16 }, (_, i) => ({
      binding: `TITLES_SHARD_${i}`,
      service: `ddk-titles-shard-${i}`,
    })),
  ]);
});

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const routeDataset = {
  id: 'urn:vessels',
  alias: 'vessels',
  versionId: 'v1',
  keyColumns: ['id'],
  disclosure: 'partial',
  disclosedColumns: ['id', 'name'],
  withheldColumns: ['cost'],
};
const routingKey = 'search-routing.json';
const reportKey = 'catalog.report.json';
const catalogKey = 'catalog.ddk.json';
const lockKey = 'catalog.lock.json';

function fixture(routing?: Record<string, unknown>, reportPin?: string) {
  const files = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const put = (key: string, value: unknown) => {
    const bytes = encode(value);
    files.set(key, bytes);
    return sha(bytes);
  };
  const catalogSha256 = put(catalogKey, {
    id: catalogId,
    version: '1',
    project: { id: 'Harbor', version: '1' },
    audience: 'public',
    datasets: [{ id: 'urn:vessels', alias: 'vessels', withheldColumns: ['cost'] }],
    identities: [{ dataset: 'vessels', kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
    versions: [{ dataset: 'vessels', id: 'v1', retention: 'present' }],
    representations: [{ id: 'file', version: 'v1', availability: 'available' }],
    releases: [],
    selections: [],
    relationships: [],
    recipes: [],
    extensions: {
      [ASSEMBLY]: {
        datasetDefinitions: {
          vessels: {
            properties: [
              { name: 'id', logicalType: 'string' },
              { name: 'name', logicalType: 'string' },
            ],
          },
        },
        disclosedDefinitionPaths: { vessels: [[{ field: 'id' }], [{ field: 'name' }]] },
      },
    },
  });
  const reportSha = put(reportKey, { status: 'unknown' });
  const lockSha256 = put(lockKey, {
    catalogOptions: { audience: 'public' },
    extensions: {
      [OUTPUT_SET]: [
        { path: catalogKey, sha256: catalogSha256 },
        { path: reportKey, sha256: reportPin ?? reportSha },
      ],
    },
  });
  if (routing)
    put(routingKey, {
      schema_version: 'ddk-search-routing-v1',
      audience: 'public',
      catalogSha256,
      catalogId,
      rowSearchUrl,
      datasets: [routeDataset],
      ...routing,
    });
  const publish = () => {
    const catalog_artifacts = [
      catalogKey,
      reportKey,
      lockKey,
      ...(routing ? [routingKey] : []),
    ].map((name) => ({ name, remote_key: name, sha256: sha(files.get(name)!) }));
    const digest = put('manifest', { catalog_artifacts });
    put('current', {
      schema_version: 'ddk-remote-pointer-v1',
      release_manifest: { remote_key: 'manifest', sha256: digest },
    });
  };
  publish();
  const store: ObjectByteStorePort = {
    async head() {
      assert.fail('No HEAD probe needed');
    },
    async getBytes(key, opts) {
      reads.push(key);
      if (key === routingKey) assert.equal(opts?.maxBytes, 524288);
      const bytes = files.get(key);
      assert.ok(bytes, key);
      return bytes;
    },
  };
  const service = (pointer = true, ttl = 30_000) =>
    new CloudflareEdgeCatalogService(
      store,
      [
        {
          id: 'harbor',
          prefix: '',
          rowSearchUrl,
          ...(pointer ? { pointerKey: 'current' } : { lockSha256 }),
        },
      ],
      'public',
      false,
      undefined,
      ttl,
    );
  return { service, files, reads, publish, catalogSha256, lockSha256, store };
}

const requestBody = { catalogId: 'harbor', dataset: 'vessels', query: 'boat' };
async function post(route: typeof search, payload: object = requestBody, signal?: AbortSignal) {
  const endpoint = route === facets ? 'facets' : route === passages ? 'passages' : 'search';
  const request = new Request('https://viewer.example/api/' + endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  return route({ request, url: new URL(request.url), locals: {} } as never) as Promise<Response>;
}
async function get(params: string) {
  const url = new URL('https://viewer.example/api/search?' + params);
  return searchGet({ request: new Request(url), url, locals: {} } as never) as Promise<Response>;
}
const setup = (catalogService: CloudflareEdgeCatalogService, reach: typeof fetch) => {
  const container = createPlatformContainer({
    provider: 'cloudflare',
    catalogService,
    env: { ROW_SEARCH: { fetch: reach } },
  });
  setTestPlatformContainer(container);
  return container;
};
function responder(sha256: string, columns = ['id', 'name']): typeof fetch {
  return async (url, init) => {
    assert.ok(init?.signal);
    const path = String(url).slice(rowSearchUrl.length);
    if (path.startsWith('/capabilities'))
      return Response.json({
        ...v2,
        catalogSha256: sha256,
        tables: { search: [{ ...table, columns }] },
      });
    if (path === '/facets')
      return Response.json({
        catalog: catalogId,
        dataset: 'vessels',
        facets: { name: ['boat'], cost: [50] },
      });
    if (path === '/passages/search') return Response.json({ docs: [{ text: 'boat' }] });
    assert.equal(path, '/search');
    return Response.json({
      catalog: catalogId,
      tables: [table],
      rows: [{ dataset: 'vessels', title: 'Boat', key: ['1'] }],
    });
  };
}
test.afterEach(() => setTestPlatformContainer(undefined));

for (const mode of ['existing', 'routing'] as const) {
  test(
    mode + ' releases serve all hot routes without the report and hydrate once for full reads',
    async () => {
      const f = fixture(mode === 'routing' ? {} : undefined);
      const service = f.service();
      setup(service, responder(f.catalogSha256));
      for (const res of [
        await post(search),
        await get('catalogId=harbor&q=boat'),
        await get('catalogIds=all&q=boat'),
        await post(search, { catalogIds: ['harbor'], query: 'boat' }),
      ]) {
        const data = await res.json();
        assert.equal(res.status, 200, JSON.stringify(data));
        assert.equal(data.results[0].title, 'Boat');
        assert.equal(data.results[0].locator.versionId, 'v1');
        assert.equal(data.skippedCatalogs, undefined);
      }
      const face = await post(facets);
      assert.equal(face.status, 200);
      assert.deepEqual((await face.json()).facets, { name: ['boat'] });
      const passage = await post(passages);
      assert.equal(passage.status, 200);
      assert.deepEqual((await passage.json()).docs, [{ text: 'boat' }]);
      const meta = await service.searchSnapshot('harbor');
      assert.equal(isCurrent(meta, table), true);
      assert.equal(isCurrent(meta, { ...table, versionId: 'old' }), false);
      assert.deepEqual(datasetKeyColumns(meta, routeDataset), ['id']);
      assert.deepEqual([...withheldDatasetColumns(meta, 'vessels')], ['cost']);
      assert.equal(showsEveryColumn(meta, { ...table, columns: ['cost'] }), false);
      assert.deepEqual(f.reads, [
        'current',
        'manifest',
        ...(mode === 'routing' ? [routingKey] : [lockKey, catalogKey]),
      ]);
      const full = await service.snapshot('harbor');
      assert.equal(full.report.status, 'unknown');
      assert.equal(await service.snapshot('harbor'), full);
      assert.deepEqual(f.reads.slice(-3).sort(), [lockKey, catalogKey, reportKey].sort());
      assert.equal(f.reads.filter((key) => key === reportKey).length, 1);
    },
  );
}

test('report pins are checked before use and report bytes only on demand', async () => {
  const inconsistent = fixture(undefined, 'f'.repeat(64));
  await assert.rejects(inconsistent.service().searchSnapshot('harbor'), {
    status: 409,
    code: 'digest_mismatch',
  });
  assert.ok(!inconsistent.reads.includes(reportKey));
  const f = fixture();
  f.files.set(reportKey, encode({ changed: true }));
  const service = f.service();
  await service.searchSnapshot('harbor');
  assert.ok(!f.reads.includes(reportKey));
  await assert.rejects(service.snapshot('harbor'), { status: 409, code: 'digest_mismatch' });
});

async function problem(response: Response, status: number, code: string) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  assert.equal(body.error.code, code);
  return body.error;
}

test('Cloudflare rejects malformed requests before list, snapshot, routing or R2 reads', async (t) => {
  const hidden = { ...routeDataset, disclosure: 'withheld', disclosedColumns: [] };
  for (const routing of [undefined, {}, { datasets: [hidden] }]) {
    const f = fixture(routing);
    const service = f.service();
    const list = t.mock.method(service, 'list');
    const snapshot = t.mock.method(service, 'snapshot');
    const routingRead = t.mock.method(service, 'searchSnapshot');
    const reach = t.mock.fn(responder(f.catalogSha256));
    setup(service, reach);
    for (const scope of ['catalogId=harbor', 'catalogIds=harbor', 'catalogIds=all']) {
      await problem(
        await get(scope + '&dataset=vessels&q=x&searchMode=fuzzy'),
        400,
        'invalid_search_request',
      );
      await problem(
        await get(scope + '&searchMode=literal&searchMode=literal'),
        400,
        'invalid_search_request',
      );
    }
    await problem(
      await get('catalogId=harbor&dataset=unknown&searchMode=bad'),
      400,
      'invalid_search_request',
    );
    for (const selection of [
      { catalogId: 'harbor' },
      { catalogIds: ['harbor'] },
      { catalogIds: 'all' },
    ]) {
      for (const invalid of [
        { queryVector: null },
        { search_fields: { bad: true } },
        { searchMode: 'bad' },
      ]) {
        await problem(
          await post(search, { ...selection, dataset: 'vessels', query: 'x', ...invalid }),
          400,
          'invalid_search_request',
        );
      }
    }
    await problem(
      await post(facets, { ...requestBody, search_fields: { bad: true } }),
      400,
      'invalid_search_request',
    );
    await problem(
      await post(passages, { ...requestBody, query: '' }),
      400,
      'invalid_search_request',
    );
    await problem(
      await post(passages, { ...requestBody, limit: -1 }),
      400,
      'invalid_search_request',
    );
    await problem(
      await get('catalogIds=all&audienceScope=enclave_private&searchMode=bad'),
      403,
      'disclosure_refused',
    );
    for (const route of [search, facets, passages]) {
      await problem(
        await post(route, {
          ...requestBody,
          audienceScope: 'enclave_private',
          search_fields: { bad: true },
        }),
        403,
        'disclosure_refused',
      );
    }
    assert.deepEqual(f.reads, []);
    for (const call of [list, snapshot, routingRead, reach]) assert.equal(call.mock.callCount(), 0);
  }
});

test('private routing and withheld targets are refused before engine paging checks or upstream calls', async () => {
  const hidden = { ...routeDataset, disclosure: 'withheld', disclosedColumns: [] };
  for (const routing of [
    { audience: 'enclave_private' },
    { datasets: [hidden] },
    { datasets: [{ ...routeDataset, audienceScope: 'enclave_private' }] },
    { datasets: [{ ...routeDataset, withheldColumns: ['name'] }] },
  ]) {
    const f = fixture(routing);
    let calls = 0;
    setup(f.service(), async () => {
      calls++;
      return Response.json({});
    });
    for (const route of [search, facets]) {
      await problem(await post(route, { ...requestBody, limit: -1 }), 403, 'disclosure_refused');
    }
    await problem(await post(passages), 403, 'disclosure_refused');
    await problem(
      await get('catalogId=harbor&dataset=vessels&limit=-1'),
      403,
      'disclosure_refused',
    );
    await problem(
      await post(search, { catalogIds: ['harbor'], dataset: 'vessels', page: -1 }),
      403,
      'disclosure_refused',
    );
    assert.equal(calls, 0);
    assert.ok(!f.reads.includes(catalogKey));
  }
  const f = fixture({});
  setup(f.service(), responder(f.catalogSha256, ['id', 'cost']));
  await problem(
    await post(search, { ...requestBody, filters: { cost: ['1'] }, limit: -1 }),
    403,
    'disclosure_refused',
  );
  await problem(
    await post(facets, { ...requestBody, field: 'cost', limit: -1 }),
    403,
    'disclosure_refused',
  );
  await problem(await post(passages), 403, 'disclosure_refused');
  assert.deepEqual(f.reads, ['current', 'manifest', routingKey]);
});

test('the routing file must be small, pinned, unambiguous and match the catalog', async () => {
  for (const invalid of [
    { schema_version: 'future' },
    { rowSearchUrl: 'https://name:pass@rows.example/harbor' },
    { datasets: [] },
    { datasets: [routeDataset, routeDataset] },
    { datasets: [{ ...routeDataset, disclosedColumns: null }] },
    { datasets: [{ ...routeDataset, withheldColumns: undefined }] },
    { datasets: [{ ...routeDataset, keyColumns: [1] }] },
    { datasets: [{ ...routeDataset, versionId: '' }] },
    { datasets: [{ ...routeDataset, disclosure: 'unknown' }] },
  ]) {
    const f = fixture(invalid);
    await assert.rejects(f.service().searchSnapshot('harbor'), {
      code: 'invalid_manifest',
      status: 409,
    });
    assert.ok(!f.reads.includes(lockKey));
  }
  const wrong = fixture({ catalogSha256: '0'.repeat(64) });
  await assert.rejects(wrong.service().searchSnapshot('harbor'), {
    code: 'catalog_mismatch',
    status: 409,
  });
  const changed = fixture({});
  changed.files.set(routingKey, encode({}));
  await assert.rejects(changed.service().searchSnapshot('harbor'), {
    code: 'digest_mismatch',
    status: 409,
  });
  const unpinned = fixture({});
  const manifest = JSON.parse(new TextDecoder().decode(unpinned.files.get('manifest')));
  delete manifest.catalog_artifacts.at(-1).sha256;
  const bytes = encode(manifest);
  unpinned.files.set('manifest', bytes);
  unpinned.files.set(
    'current',
    encode({
      schema_version: 'ddk-remote-pointer-v1',
      release_manifest: { remote_key: 'manifest', sha256: sha(bytes) },
    }),
  );
  await assert.rejects(unpinned.service().searchSnapshot('harbor'), {
    code: 'invalid_manifest',
    status: 409,
  });
  assert.deepEqual(unpinned.reads, ['current', 'manifest']);
  for (const size of [270 * 1024, 524287, 524288, 524289]) {
    const f = fixture({});
    const data = new TextDecoder().decode(f.files.get(routingKey));
    f.files.set(routingKey, new TextEncoder().encode(data.padEnd(size)));
    f.publish();
    const result = f.service().searchSnapshot('harbor');
    if (size < 524288) assert.equal((await result).catalog.id, catalogId);
    else await assert.rejects(result, { code: 'file_budget', status: 413 });
  }
});

test('only an unindexed search asks for a complete read recommendation', async () => {
  const f = fixture({});
  const service = f.service();
  setup(service, async () => Response.json({ problem: 'broken' }, { status: 503 }));
  await problem(await post(search), 503, 'search_unavailable');
  assert.deepEqual(f.reads, ['current', 'manifest', routingKey]);
  setup(service, async () => Response.json({ problem: 'missing' }, { status: 404 }));
  const error = await problem(await post(search), 404, 'search_not_indexed');
  assert.equal(error.data.fallback.catalogSha256, f.catalogSha256);
  assert.equal(error.data.fallback.dataset, 'vessels');
  assert.equal(error.data.fallback.catalogVersion, '1');
  assert.deepEqual(f.reads.slice(-3).sort(), [lockKey, catalogKey, reportKey].sort());
});

test('an index pin mismatch requires the full release and retries only a compatible table', async () => {
  for (const versionId of ['v1', 'v2']) {
    const f = fixture({});
    const other = 'c'.repeat(64);
    const pins: (string | null)[] = [];
    setup(f.service(), async (url, init) => {
      assert.ok(init?.signal);
      if (String(url).endsWith('/capabilities?tables=1')) {
        return Response.json({
          catalogSha256: other,
          tables: { search: [{ ...table, versionId }] },
        });
      }
      if (String(url).endsWith('/facets')) {
        pins.push(new Headers(init.headers).get('x-ddk-catalog-sha256'));
        if (pins.length === 1) return new Response(null, { status: 409 });
      }
      return responder(other)(url, init);
    });
    const reply = await post(facets);
    if (versionId === 'v1') {
      assert.equal(reply.status, 200);
      assert.deepEqual(pins, [f.catalogSha256, other]);
    } else {
      await problem(reply, 409, 'catalog_mismatch');
      assert.deepEqual(pins, [f.catalogSha256]);
    }
    assert.deepEqual(f.reads.slice(-3).sort(), [lockKey, catalogKey, reportKey].sort());
  }
});

test('a rotated pointer cannot lend a different release to an earlier search', async () => {
  for (const key of [catalogKey, reportKey]) {
    const f = fixture({});
    const service = f.service(true, 0);
    const snapshot = await service.searchSnapshot('harbor');
    assert.ok('fullSnapshot' in snapshot);
    const previous = JSON.parse(new TextDecoder().decode(f.files.get(key)));
    const change = key === catalogKey ? { version: '2' } : { status: 'not_run' };
    f.files.set(key, encode({ ...previous, ...change }));
    const lock = JSON.parse(new TextDecoder().decode(f.files.get(lockKey)));
    lock.extensions[OUTPUT_SET][key === catalogKey ? 0 : 1].sha256 = sha(f.files.get(key)!);
    f.files.set(lockKey, encode(lock));
    f.publish();
    await assert.rejects(snapshot.fullSnapshot(), { code: 'catalog_mismatch', status: 409 });
  }
});

test('only digest-verified origin bytes enter the cache, and a fresh service skips hit digests', async (t) => {
  const f = fixture();
  const cache = new Map<string, Response>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const seen: string[] = [];
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        async match(key: string) {
          seen.push(key);
          return cache.get(key)?.clone();
        },
        async put(key: string, response: Response) {
          cache.set(key, response);
        },
      },
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'caches', previous);
    else Reflect.deleteProperty(globalThis, 'caches');
  });
  const digest = t.mock.method(crypto.subtle, 'digest');
  const original = f.files.get(lockKey)!;
  f.files.set(lockKey, encode({ corrupt: true }));
  await assert.rejects(f.service(false).searchSnapshot('harbor'), {
    code: 'digest_mismatch',
    status: 409,
  });
  assert.equal(cache.size, 0);
  assert.equal(digest.mock.callCount(), 1);
  assert.deepEqual(seen, ['https://ddk.example/_ddk-cache/pinned-v1/' + f.lockSha256]);
  f.files.set(lockKey, original);
  await f.service(false).searchSnapshot('harbor');
  assert.equal(cache.size, 2);
  assert.equal(digest.mock.callCount(), 3);
  const before = f.reads.length;
  const warm = await f.service(false).searchSnapshot('harbor');
  assert.equal(warm.catalog.id, catalogId);
  assert.equal(f.reads.length, before);
  assert.equal(digest.mock.callCount(), 3);
  assert.equal(seen.length, 5);
  const invalid = new CloudflareEdgeCatalogService(
    {
      async head() {
        assert.fail();
      },
      async getBytes() {
        assert.fail();
      },
    },
    [{ id: 'invalid', prefix: '', lockSha256: '../bad' }],
  );
  await assert.rejects(invalid.snapshot('invalid'), { code: 'digest_mismatch', status: 409 });
  assert.equal(seen.length, 5);
});

test('worker refusals win even when the body stalls, with timers and listeners released', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture({});
  const seen: AbortSignal[] = [];
  let cancelled = 0;
  const service = f.service();
  for (const rejectAt of ['/capabilities', '/search']) {
    setup(service, async (url, init) => {
      assert.ok(init?.signal);
      seen.push(init.signal);
      if (!String(url).endsWith(rejectAt)) return responder(f.catalogSha256)(url, init);
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled++;
          },
        }),
        { status: 403 },
      );
    });
    await problem(await post(search), 403, 'disclosure_refused');
  }
  assert.equal(cancelled, 2);
  assert.equal(seen.length, 3);
  t.mock.timers.tick(LIMITS.rowSearchMs);
  for (const signal of seen) {
    assert.equal(signal.aborted, false);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  }
  assert.deepEqual(f.reads, ['current', 'manifest', routingKey]);
});

test('exact and graph calls release API slots on their own deadlines and client abort', async (t) => {
  const snapshot = {
    ...(await fixture().service().snapshot('harbor')),
    exactKeyUrl: rowSearchUrl,
    graphIndexUrl: rowSearchUrl,
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = new Map<string, AbortSignal>();
  const stalled: typeof fetch = async (url, init) => {
    assert.ok(init?.signal);
    signals.set(String(url).slice(rowSearchUrl.length), init.signal);
    return new Promise<Response>(() => {});
  };
  const exact = new ExactResolveClient({ service: { fetch: stalled } });
  const graph = new GraphQueryClient({ service: { fetch: stalled } });
  const node = { dataset: 'vessels', key: ['1'] };
  const caller = new AbortController();
  const resolving = withApi(async () =>
    Response.json(
      await exact.resolve(
        { catalogId: 'harbor', dataset: 'vessels', fields: ['id'], key: '1' },
        { snapshot },
      ),
    ),
  );
  const neighbors = withApi(async () =>
    Response.json(await graph.neighbors({ catalogId: 'harbor', node }, { snapshot })),
  );
  const paths = withApi(async () =>
    Response.json(
      await graph.paths({ catalogId: 'harbor', start: node }, { snapshot, signal: caller.signal }),
    ),
  );
  assert.deepEqual([...signals.keys()], ['/resolve', '/graph/neighbors', '/graph/paths']);
  caller.abort();
  assert.equal(signals.get('/graph/paths')!.aborted, true);
  t.mock.timers.tick(LIMITS.exactResolveMs - 1);
  assert.equal(signals.get('/resolve')!.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signals.get('/resolve')!.aborted, true);
  assert.equal(signals.get('/graph/neighbors')!.aborted, false);
  await problem(await resolving, 504, 'search_interrupted');
  assert.equal((await paths).ok, false);
  t.mock.timers.tick(LIMITS.graphQueryMs - LIMITS.exactResolveMs);
  assert.equal(signals.get('/graph/neighbors')!.aborted, true);
  await problem(await neighbors, 504, 'search_interrupted');
  for (const signal of signals.values()) assert.equal(getEventListeners(signal, 'abort').length, 0);
  const recovered = await Promise.all(
    Array.from({ length: 32 }, () => withApi(async () => new Response())),
  );
  assert.ok(recovered.every((response) => response.ok));
});

test('32 stuck binding calls release every active slot on client abort or deadline', async (t) => {
  const f = fixture({});
  const service = f.service();
  await service.searchSnapshot('harbor');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals: AbortSignal[] = [];
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  setup(service, async (_input, init) => {
    assert.ok(init?.signal);
    signals.push(init.signal);
    if (signals.length === 32) ready();
    return new Promise<Response>(() => {});
  });
  const clients = Array.from({ length: 32 }, () => new AbortController());
  const pending = clients.map((client) => post(facets, requestBody, client.signal));
  await started;
  const busy = await post(facets);
  await problem(busy, 503, 'server_busy');
  assert.equal(busy.headers.get('Retry-After'), '1');
  for (const client of clients.slice(0, 16)) client.abort();
  t.mock.timers.tick(LIMITS.rowSearchMs);
  const replies = await Promise.all(pending);
  for (const reply of replies.slice(16)) await problem(reply, 504, 'search_interrupted');
  assert.ok(replies.slice(0, 16).every((r) => !r.ok));
  for (const signal of signals) {
    assert.ok(signal.aborted);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  }
  setup(service, responder(f.catalogSha256));
  const next = await Promise.all(clients.map(() => post(facets)));
  assert.ok(next.every((r) => r.status === 200));
});

test('a stalled body is cancelled and late fetch responses are discarded without holding a slot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let cancelled = 0;
  const hanging = () =>
    new Response(
      new ReadableStream({
        cancel() {
          cancelled++;
          return new Promise<void>(() => {});
        },
      }),
    );
  let signal: AbortSignal | null | undefined;
  const read = fetchIndex(
    async (_url, init) => {
      signal = init.signal;
      return hanging();
    },
    rowSearchUrl,
    { method: 'POST' },
  );
  await Promise.resolve();
  t.mock.timers.tick(LIMITS.rowSearchMs);
  await assert.rejects(read, { name: 'TimeoutError' });
  assert.equal(cancelled, 1);
  assert.ok(signal?.aborted);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  let finish!: (response: Response) => void;
  const ignored = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const controller = new AbortController();
  const wait = withApi(async () => {
    await fetchIndex(() => ignored, rowSearchUrl, { method: 'POST' }, controller.signal);
    return new Response();
  });
  controller.abort();
  assert.equal((await wait).ok, false);
  finish(hanging());
  await Promise.resolve();
  assert.equal(cancelled, 2);
});

test('cross-catalog searchAll bounds concurrent catalog calls to 3 across 6 catalogs', async () => {
  let active = 0;
  let peak = 0;
  const started: string[] = [];
  const { ASSEMBLY } = await import('../../src/server/shared');
  const snapshots = Array.from({ length: 6 }, (_, i) => ({
    id: `cat-${i}`,
    title: `Catalog ${i}`,
    audience: 'public',
    rowSearchUrl: `https://row-search.internal/cat-${i}`,
    catalog: {
      id: `urn:test:cat-${i}`,
      title: `Catalog ${i}`,
      extensions: { [ASSEMBLY]: { disclosedDefinitionPaths: { items: [[{ field: 'id' }]] } } },
      datasets: [
        {
          id: `urn:test:cat-${i}:ds`,
          alias: 'items',
          title: 'Items',
          columns: [{ name: 'id', physicalType: 'string' }],
          primaryKey: ['id'],
          rowCount: 1,
          versionId: 'v1',
        },
      ],
      versions: [{ id: 'v1', dataset: 'items', retention: 'present' }],
      representations: [{ id: 'items-file', version: 'v1', availability: 'available' }],
      identities: [],
    },
    definitions: {
      items: {
        properties: [{ name: 'id', logicalType: 'string' }],
      },
    },
  }));

  const { RowSearch } = await import('../../src/server/row-search');
  const engine = new RowSearch({ isConfigured: () => false } as never, undefined, async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/capabilities')) {
      return new Response(
        JSON.stringify({
          schema_version: 'ddk-search-graph-v2',
          capabilities: ['sparse'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    const cat = new URL(url).pathname.split('/')[1]!;
    started.push(cat);
    active += 1;
    if (active > peak) peak = active;
    await new Promise((r) => setTimeout(r, 15));
    active -= 1;
    return new Response(
      JSON.stringify({
        schema_version: 'ddk-search-graph-v2',
        catalog: `urn:test:${cat}`,
        tables: [
          {
            dataset: 'items',
            datasetId: `urn:test:${cat}:ds`,
            versionId: 'v1',
            title: 'id',
            key: ['id'],
            text: ['id'],
            facets: [],
            metadataFields: [],
          },
        ],
        rows: [{ dataset: 'items', key: [`row-${cat}`], title: `Hit ${cat}`, score: 1.0 }],
        more: false,
        unread: false,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });

  const out = (await engine.searchAll(
    { query: 'dual eligibles', limit: 10, page: 1, catalogIds: 'all' },
    { snapshots: snapshots as never[], explicitCatalogIds: false },
  )) as { results: unknown[] };
  assert.equal(started.length, 6);
  assert.ok(peak <= 3, `expected peak concurrent catalog calls <= 3, got ${peak}`);
  assert.equal(out.results.length, 6);
});

test('release SWR serves verified routing during one stalled refresh, then blocks at five minutes', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const f = fixture({});
  const work: Promise<unknown>[] = [];
  const service = await f.service(true, 30_000).forRequest((p) => work.push(p));
  const cached = await service.searchSnapshot('harbor');
  const read = f.store.getBytes.bind(f.store);
  let resume!: () => void;
  const stalled = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let probes = 0;
  f.store.getBytes = async (key, options) => {
    if (key === 'current') {
      probes++;
      await stalled;
    }
    return read(key, options);
  };
  now += 29_999;
  assert.equal(await service.searchSnapshot('harbor'), cached);
  assert.equal(probes, 0);
  now++;
  const stale = await Promise.all([
    service.searchSnapshot('harbor'),
    service.searchSnapshot('harbor'),
  ]);
  assert.ok(stale.every((s) => s === cached));
  assert.equal(probes, 1);
  assert.equal(work.length, 1);
  f.files.set('current', encode({}));
  now = 1000 + LIMITS.maxStaleMs;
  let done = false;
  const hard = service.searchSnapshot('harbor').finally(() => {
    done = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(done, false);
  resume();
  await assert.rejects(hard, { code: 'invalid_pointer' });
  await Promise.all(work);
  assert.equal(probes, 2);
  await assert.rejects(service.searchSnapshot('harbor'), { code: 'invalid_pointer' });
  await assert.rejects(f.service().searchSnapshot('harbor'), { code: 'invalid_pointer' });
});

test('a mismatched replacement routing digest cannot displace a verified snapshot', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const f = fixture({});
  const work: Promise<unknown>[] = [];
  const service = await f.service(true, 20).forRequest((p) => work.push(p));
  const trusted = await service.searchSnapshot('harbor');
  const original = f.files.get(routingKey)!;
  const next = { ...JSON.parse(new TextDecoder().decode(original)), title: 'Updated' };
  f.files.set(routingKey, encode(next));
  f.publish();
  f.files.set(routingKey, original);
  now += 20;
  assert.equal(await service.searchSnapshot('harbor'), trusted);
  await work[0];
  f.files.set(routingKey, encode(next));
  assert.equal(await service.searchSnapshot('harbor'), trusted);
  assert.equal(work.length, 1);
  now += 1000;
  assert.equal(await service.searchSnapshot('harbor'), trusted);
  await work[1];
  assert.equal((await service.searchSnapshot('harbor')).title, 'Updated');
  assert.equal(work.length, 2);
});

test('GET and POST pass only validated grouping and super-index options to search', async () => {
  const f = fixture({});
  const captured: Record<string, unknown>[] = [];
  const reach = responder(f.catalogSha256);
  setup(f.service(), async (url, init) => {
    if (String(url).endsWith('/search')) captured.push(JSON.parse(String(init?.body)));
    return reach(url, init);
  });
  const params = 'catalogId=harbor&dataset=vessels&q=boat';
  assert.equal((await get(params + '&collapseGroups=1')).status, 400);
  assert.equal((await post(search, { ...requestBody, groupCollapseStage: 'unknown' })).status, 400);
  assert.deepEqual(f.reads, []);
  const opts = {
    collapseGroups: true,
    groupCollapseStage: 'edition_collapse',
    useSuperIndex: false,
  };
  assert.equal((await post(search, { ...requestBody, ...opts })).status, 200);
  assert.equal(
    (
      await get(
        params + '&collapseGroups=true&groupCollapseStage=edition_collapse&useSuperIndex=false',
      )
    ).status,
    200,
  );
  assert.equal(captured.length, 2);
  for (const req of captured) for (const [k, v] of Object.entries(opts)) assert.equal(req[k], v);
});

test('an expired release refresh survives cancellation by its first caller', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const f = fixture({});
  const service = f.service();
  const snapshot = await service.searchSnapshot('harbor');
  now += LIMITS.maxStaleMs;
  let resume!: () => void;
  const stalled = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const read = f.store.getBytes.bind(f.store);
  let probes = 0;
  f.store.getBytes = async (key, options) => {
    if (key === 'current') {
      probes++;
      await stalled;
      options?.signal?.throwIfAborted();
    }
    return read(key, options);
  };
  const first = new AbortController();
  const second = new AbortController();
  const cancelled = service.searchSnapshot('harbor', first.signal);
  const waiting = service.searchSnapshot('harbor', second.signal);
  first.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(getEventListeners(first.signal, 'abort').length, 0);
  resume();
  assert.equal(await waiting, snapshot);
  assert.equal(getEventListeners(second.signal, 'abort').length, 0);
  assert.equal(await service.searchSnapshot('harbor'), snapshot);
  assert.equal(probes, 2);
});

test('super-index GET and POST validate all six public catalogs in one call and preserve mode and PCA pins', async () => {
  const ids = ['one', 'two', 'three', 'four', 'five', 'six'];
  const calls: Record<string, unknown>[] = [];
  const service = fixture({}).service();
  const base = await service.searchSnapshot('harbor');
  assert.ok('fullSnapshot' in base);
  const list = await service.list();
  service.list = async () => ({
    ...list,
    catalogs: ids.map((id) => ({
      ...list.catalogs[0]!,
      id,
      capabilities: { ...list.catalogs[0]!.capabilities, search: id !== 'six' },
    })),
  });
  service.searchSnapshot = async (id) => ({
    ...base,
    id,
    catalog: { ...base.catalog, id: 'urn:' + id },
  });
  const container = setup(service, async (url, init) => {
    assert.ok(String(url).endsWith('/all-titles/search'));
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({
      tables: [table],
      rows: ids.map((catalog) => ({ catalog, dataset: 'vessels', title: 'Boat', key: ['1'] })),
    });
  });
  const space = { projectionBasis: 'pca', pcaBasisSha256: 'sha256:' + 'a'.repeat(64), dim: 2 };
  const params = 'catalogId=one&q=boat&useSuperIndex=true';
  for (const mode of ['sparse', 'hybrid']) {
    const vector = mode === 'hybrid' ? { queryVector: [1, 0], queryVectorSpace: space } : {};
    const extra =
      mode === 'hybrid'
        ? '&queryVector=[1,0]&queryVectorSpace=' + encodeURIComponent(JSON.stringify(space))
        : '';
    for (const response of [
      await get(params + '&mode=' + mode + extra),
      await post(search, { catalogId: 'one', query: 'boat', mode, useSuperIndex: true, ...vector }),
    ]) {
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.deepEqual(
        body.results.map((r: { locator: { catalogId: string } }) => r.locator.catalogId),
        ids,
      );
      assert.equal(body.degraded, undefined);
    }
  }
  assert.deepEqual(
    calls.map((r) => r.mode),
    ['sparse', 'sparse', 'hybrid', 'hybrid'],
  );
  for (const call of calls.slice(2)) assert.deepEqual(call.queryVectorSpace, space);
  assert.equal((await get(params + '&mode=other')).status, 400);
  assert.equal((await post(search, { ...requestBody, mode: 'other' })).status, 400);
  assert.equal(calls.length, 4);
  const direct = await container.rowSearch!.search(
    { catalogId: 'one', query: 'boat', useSuperIndex: true },
    { snapshot: base },
  );
  assert.equal((direct.results as unknown[]).length, 6);
  assert.equal(direct.degraded, undefined);
});

test('PCA basis accepts bare or tagged SHA-256 digests and rejects malformed pins', () => {
  const hex = 'a'.repeat(64);
  for (const pcaBasisSha256 of [hex, 'sha256:' + hex, 'SHA256:' + hex.toUpperCase(), undefined])
    assert.equal(isValidQueryVectorSpace({ projectionBasis: 'pca', pcaBasisSha256 }), true);
  for (const pcaBasisSha256 of ['sha256:bad', 'sha1:' + hex, null, 42])
    assert.equal(isValidQueryVectorSpace({ projectionBasis: 'pca', pcaBasisSha256 }), false);
});

test('GET/POST /api/search refuse non-zero visibility_rank with 403 before snapshot reads, and titleMetadata preserves wholly disclosed catalogs on 409 capabilities pin lag', async () => {
  let snapshotCalls = 0;
  const service = {
    list: async () => {
      snapshotCalls += 1;
      return { catalogs: [] };
    },
    searchSnapshot: async () => {
      snapshotCalls += 1;
      throw new Error('must not be called on 403');
    },
  } as unknown as Parameters<typeof setup>[0];
  setup(service, async () => {
    snapshotCalls += 1;
    return Response.json({});
  });

  const get403 = await get('catalogIds=all&q=vessels&visibility_rank=1');
  assert.equal(get403.status, 403);
  assert.equal((await get403.json()).error?.code, 'disclosure_refused');

  const postQuery403 = await search({
    request: new Request('https://site.example/api/search?visibility_rank=1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ catalogIds: 'all', query: 'vessels' }),
    }),
    locals: {},
  } as Parameters<typeof search>[0]);
  assert.equal(postQuery403.status, 403);

  const postBody403 = await post(search, {
    catalogIds: 'all',
    query: 'vessels',
    filters: { visibility_rank: ['1'] },
  });
  assert.equal(postBody403.status, 403);
  assert.equal((await postBody403.json()).error?.code, 'disclosure_refused');
  assert.equal(snapshotCalls, 0, '403 disclosure_refused must happen before any catalog/worker I/O');

  // Wholly disclosed RoutingSnapshot survives 409 per-catalog capabilities lag while 403 fails closed.
  const pin = 'e'.repeat(64);
  const internalHarborUrl = rowSearchUrl;
  const wholeFull = {
    id: 'harbor',
    audience: 'public' as const,
    rowSearchUrl: internalHarborUrl,
    identity: { catalogSha256: pin, lockSha256: 'f'.repeat(64), reportSha256: '0'.repeat(64) },
    catalog: {
      id: catalogId,
      version: '1',
      project: { id: 'Harbor', version: '1' },
      audience: 'public' as const,
      datasets: [{ id: 'urn:vessels', alias: 'vessels' }],
      identities: [{ dataset: 'vessels', kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
      versions: [{ dataset: 'vessels', id: 'v1', retention: 'present' }],
      representations: [{ id: 'file', version: 'v1', availability: 'available' }],
      releases: [],
      selections: [],
      relationships: [],
      recipes: [],
      extensions: {
        [ASSEMBLY]: {
          datasetDefinitions: {
            vessels: {
              properties: [
                { name: 'id', logicalType: 'string' },
                { name: 'name', logicalType: 'string' },
              ],
            },
          },
          disclosedDefinitionPaths: { vessels: [[{ field: 'id' }], [{ field: 'name' }]] },
        },
      },
    },
    definitions: {
      vessels: {
        properties: [
          { name: 'id', logicalType: 'string' },
          { name: 'name', logicalType: 'string' },
        ],
      },
    },
  };
  const routingSnap = {
    id: 'harbor',
    audience: 'public' as const,
    rowSearchUrl: internalHarborUrl,
    identity: wholeFull.identity,
    catalog: {
      id: catalogId,
      datasets: [
        {
          id: 'urn:vessels',
          alias: 'vessels',
          versionId: 'v1',
          keyColumns: ['id'],
          disclosure: 'disclosed' as const,
          disclosedColumns: ['id', 'name'],
          withheldColumns: [],
        },
      ],
    },
    fullSnapshot: async () => wholeFull,
  };
  for (const capStatus of [409, 403] as const) {
    const c = setup(service, async (url) => {
      const href = String(url);
      if (href.endsWith('/all-titles/search')) {
        return Response.json({
          tables: [],
          rows: [{ catalog: 'harbor', dataset: 'vessels', key: ['1'], title: 'Swift' }],
        });
      }
      if (href.includes('/harbor/capabilities?tables=titles')) {
        return Response.json(
          { problem: capStatus === 403 ? 'unsupported' : 'missing' },
          { status: capStatus },
        );
      }
      return Response.json({ problem: 'missing' }, { status: 404 });
    });
    const out = await c.rowSearch!.searchAll!(
      { catalogIds: 'all', query: 'swift', useSuperIndex: true },
      { snapshots: [routingSnap as never] },
    );
    assert.equal(
      (out.results as unknown[]).length,
      capStatus === 409 ? 1 : 0,
      `capStatus=${capStatus}`,
    );
    assert.equal(out.degraded, capStatus === 409 ? undefined : true, `capStatus=${capStatus}`);
  }
});
