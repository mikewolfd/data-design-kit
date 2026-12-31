import assert from 'node:assert/strict';
import test from 'node:test';

import {
  resolveCatalogRegistryConfig,
  searchGraphWorker,
  type Bucket,
  type SearchGraphWorkerEngine,
} from '../../search-server/serve';
import {
  createMultiplexedShardWorker,
  MAX_SHARD_REQUEST_BYTES,
  parseShardAllowlist,
  SHARD_SEARCH_PATH,
} from '../../search-server/shard-serve';

const MANIFEST_V2 = {
  schema_version: 'ddk-search-graph-v2' as const,
  catalog: 'harbor',
  catalogSha256: 'a'.repeat(64),
  capabilities: ['sparse', 'graph_neighbors'],
  planes: {
    search: [
      {
        dataset: 'vessels',
        datasetId: 'urn:test:vessels',
        versionId: 'v1',
        key: ['id'],
        title: 'name',
        text: ['name'],
        index: 'b'.repeat(64),
        rows: 1,
        long: 0,
      },
    ],
    graph: {
      index: 'c'.repeat(64),
      nodes: 1,
      edges: 0,
      nodeTables: [{ nodeIndex: 0, external: false, dataset: 'vessels', key: ['id'] }],
      edgeTypes: [],
    },
  },
};

function makeCountingBucket(objects: Record<string, unknown>) {
  const reads: string[] = [];
  const bucket: Bucket = {
    async get(key) {
      reads.push(key);
      if (!Object.hasOwn(objects, key)) return null;
      return {
        async json() {
          return objects[key];
        },
      };
    },
  };
  return { bucket, reads };
}

test('resolveCatalogRegistryConfig validates safe prefixes, JSON shape, prototype keys, and audience scope', () => {
  const { bucket } = makeCountingBucket({});
  const ok = resolveCatalogRegistryConfig({
    ROW_SEARCH_BUCKET: bucket,
    CATALOG_ROOT_PREFIX: 'atlas',
    CATALOG_REGISTRY_JSON: JSON.stringify({
      peer: { prefix: 'atlas/peer', directoryUrl: 'graph_blocks/graph_block_shards.json' },
      closed: { audienceScope: 'enclave_private' },
    }),
  });
  assert.equal(Object.getPrototypeOf(ok.catalogRegistry), null);
  assert.equal(ok.catalogRootPrefix, 'atlas');
  assert.equal(ok.catalogRegistry?.peer?.prefix, 'atlas/peer');
  assert.equal(ok.catalogRegistry?.closed?.audienceScope, 'enclave_private');

  for (const badEnv of [
    { ROW_SEARCH_BUCKET: bucket, CATALOG_ROOT_PREFIX: '../escape' },
    { ROW_SEARCH_BUCKET: bucket, CATALOG_ROOT_PREFIX: 'atlas/%2e%2e' },
    { ROW_SEARCH_BUCKET: bucket, CATALOG_REGISTRY_JSON: 'not-json' },
    { ROW_SEARCH_BUCKET: bucket, CATALOG_REGISTRY_JSON: '[]' },
    { ROW_SEARCH_BUCKET: bucket, CATALOG_REGISTRY_JSON: '{"peer":{"prefix":"/abs"}}' },
    { ROW_SEARCH_BUCKET: bucket, CATALOG_REGISTRY_JSON: '{"peer":{"audienceScope":"internal"}}' },
    { ROW_SEARCH_BUCKET: bucket, CATALOG_REGISTRY_JSON: '{"BAD/NAME":{}}' },
    { ROW_SEARCH_BUCKET: bucket, CATALOG_REGISTRY_JSON: '{"constructor":{}}' },
    { ROW_SEARCH_BUCKET: bucket, CATALOG_REGISTRY_JSON: '{"__proto__":{}}' },
  ]) {
    assert.throws(() => resolveCatalogRegistryConfig(badEnv));
  }
});

test('searchGraphWorker enforces 403 ordering, nested audience scope, SHARD_BINDINGS_JSON, and LRU dispose()', async () => {
  const seenFactoryCalls: Array<{
    catalogRegistry?: Record<string, unknown>;
    catalogRootPrefix?: string;
  }> = [];
  const captured: Array<{
    catalogRegistry?: unknown;
    catalogRootPrefix?: unknown;
    shardBindings?: unknown;
  }> = [];
  let disposedCount = 0;

  const makeEngine = (opts?: {
    catalogRegistry?: Record<string, unknown>;
    catalogRootPrefix?: string;
  }): SearchGraphWorkerEngine => {
    if (opts) seenFactoryCalls.push(opts);
    return {
      capabilities: ['sparse', 'graph_neighbors'],
      dispose() {
        disposedCount += 1;
      },
      async graphNeighbors(_bucket, _manifest, _req, ctx) {
        captured.push({
          catalogRegistry: ctx.catalogRegistry,
          catalogRootPrefix: ctx.catalogRootPrefix,
          shardBindings: ctx.env.SHARD_BINDINGS,
        });
        return { neighbors: [], rangeGets: { total: 0 } };
      },
    };
  };

  const worker = searchGraphWorker(makeEngine(), {
    createEngineForEnv: (opts) => makeEngine(opts),
  });
  const registryJson = JSON.stringify({
    peer: { prefix: 'atlas/peer' },
    secret: { audienceScope: 'enclave_private' },
    nested: { directory: { audience_scope: 'enclave_private' } },
  });

  // 1a. env.AUDIENCE_SCOPE=enclave_private returns 403 strictly before 413/400/R2.
  const scopeBucket = makeCountingBucket({ 'harbor/current.json': MANIFEST_V2 });
  const scopeRes = await worker.fetch(
    new Request('https://index.example/harbor/graph/neighbors', {
      method: 'POST',
      body: 'x'.repeat(40_000),
    }),
    { ROW_SEARCH_BUCKET: scopeBucket.bucket, AUDIENCE_SCOPE: 'enclave_private' },
    {},
  );
  assert.equal(scopeRes.status, 403);
  assert.equal(scopeBucket.reads.length, 0);

  // 1b. Direct request to enclave_private or nested-enclave catalog returns 403 strictly before 413/400/R2.
  for (const cat of ['secret', 'nested']) {
    const privBucket = makeCountingBucket({ [`${cat}/current.json`]: MANIFEST_V2 });
    const privRes = await worker.fetch(
      new Request(`https://index.example/${cat}/graph/neighbors`, {
        method: 'POST',
        body: 'x'.repeat(40_000),
      }),
      {
        ROW_SEARCH_BUCKET: privBucket.bucket,
        CATALOG_REGISTRY_JSON: registryJson,
        CATALOG_ROOT_PREFIX: 'atlas',
      },
      {},
    );
    assert.equal(privRes.status, 403);
    assert.deepEqual(await privRes.json(), { problem: 'unsupported', code: 'disclosure_refused' });
    assert.equal(privBucket.reads.length, 0);
  }

  // 1c. Prototype-chain catalog name (`constructor`) does not falsely hit Object.prototype.
  const protoBucket = makeCountingBucket({});
  const protoRes = await worker.fetch(
    new Request('https://index.example/constructor/graph/neighbors', {
      method: 'POST',
      body: JSON.stringify({ node: { dataset: 'vessels', key: ['v1'] } }),
    }),
    { ROW_SEARCH_BUCKET: protoBucket.bucket, CATALOG_REGISTRY_JSON: registryJson },
    {},
  );
  assert.equal(protoRes.status, 404);

  // 2. Public request forwards catalogRegistry/catalogRootPrefix/SHARD_BINDINGS and caches instance.
  const pubBucket = makeCountingBucket({ 'harbor/current.json': MANIFEST_V2 });
  const env = {
    ROW_SEARCH_BUCKET: pubBucket.bucket,
    CATALOG_REGISTRY_JSON: registryJson,
    CATALOG_ROOT_PREFIX: 'atlas',
    SHARD_BINDINGS_JSON: JSON.stringify({ shard_0000: 'SHARD_WORKERS' }),
  };
  const body = JSON.stringify({ node: { dataset: 'vessels', key: ['v1'] } });
  assert.equal(
    (
      await worker.fetch(
        new Request('https://index.example/harbor/graph/neighbors', { method: 'POST', body }),
        env,
        {},
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await worker.fetch(
        new Request('https://index.example/harbor/graph/neighbors', { method: 'POST', body }),
        env,
        {},
      )
    ).status,
    200,
  );
  assert.equal(seenFactoryCalls.length, 2);
  assert.equal(captured[0]?.catalogRootPrefix, 'atlas');
  assert.equal((captured[0]?.shardBindings as Record<string, string>)?.shard_0000, 'SHARD_WORKERS');

  // 3. Evicting past maxConfiguredEngines (8) invokes dispose() cleanly (constructor + harbor + atlas-0..7 = 10 -> 2 evicted).
  for (let i = 0; i < 8; i += 1) {
    assert.equal(
      (
        await worker.fetch(
          new Request('https://index.example/harbor/graph/neighbors', { method: 'POST', body }),
          { ROW_SEARCH_BUCKET: pubBucket.bucket, CATALOG_ROOT_PREFIX: `atlas-${i}` },
          {},
        )
      ).status,
      200,
    );
  }
  assert.equal(disposedCount, 2);
});

test('createMultiplexedShardWorker enforces AUDIENCE_SCOPE, trailing-slash r2Prefix, allowlist, null-proto, and <=120 bucket proxy', async () => {
  const { bucket, reads } = makeCountingBucket({ 'shards/shard_0000/a.bin': { ok: true } });
  const seenCalls: Array<{
    resolved: { shardId: string; manifestKey: string; r2Prefix: string };
    manifestKey: unknown;
    maxSub: unknown;
    hasSearchBucket: boolean;
  }> = [];
  const worker = createMultiplexedShardWorker(async (_req, env, _ctx, resolved) => {
    seenCalls.push({
      resolved,
      manifestKey: env.MANIFEST_KEY,
      maxSub: env.MAX_SUBREQUESTS,
      hasSearchBucket: typeof (env.SEARCH_BUCKET as Bucket | undefined)?.get === 'function',
    });
    return Response.json({ ok: true, resolved });
  });
  const allowlist = JSON.stringify({
    shard_0000: {
      manifestKey: 'shards/shard_0000/range_manifest.json',
      r2Prefix: 'shards/shard_0000/',
      audienceScope: 'public',
    },
    shard_derived: {
      manifestKey: 'shards/derived/range_manifest.json',
      audienceScope: 'public',
    },
    shard_priv: {
      manifestKey: 'shards/priv/range_manifest.json',
      r2Prefix: 'shards/priv',
      audienceScope: 'enclave_private',
    },
  });
  const baseEnv = { ROW_SEARCH_BUCKET: bucket, SHARD_MANIFEST_ALLOWLIST_JSON: allowlist };
  const validBody = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      schema: 'fast-search/shard-search-request',
      version: 1,
      shard: { shardId: 'shard_0000', r2Prefix: 'shards/shard_0000/' },
      topK: 10,
      ...overrides,
    });

  // Wrong path / method.
  assert.equal(
    (
      await worker.fetch(
        new Request('https://shard.internal/other', { method: 'POST' }),
        baseEnv,
        {},
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await worker.fetch(
        new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, { method: 'GET' }),
        baseEnv,
        {},
      )
    ).status,
    405,
  );

  // 403 strictly before 413/400 on env.AUDIENCE_SCOPE and query param scope.
  for (const [req, env] of [
    [
      new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, {
        method: 'POST',
        body: 'x'.repeat(MAX_SHARD_REQUEST_BYTES + 10),
      }),
      { ...baseEnv, AUDIENCE_SCOPE: 'enclave_private' },
    ],
    [
      new Request(`https://shard.internal${SHARD_SEARCH_PATH}?audience_scope=enclave_private`, {
        method: 'POST',
        body: 'x'.repeat(MAX_SHARD_REQUEST_BYTES + 10),
      }),
      baseEnv,
    ],
  ] as const) {
    assert.equal((await worker.fetch(req, env, {})).status, 403);
  }
  assert.equal(reads.length, 0);

  // Oversized public body returns 413.
  assert.equal(
    (
      await worker.fetch(
        new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, {
          method: 'POST',
          body: 'x'.repeat(MAX_SHARD_REQUEST_BYTES + 10),
        }),
        baseEnv,
        {},
      )
    ).status,
    413,
  );

  // Unlisted, enclave_private, traversal, mismatched prefix (including omitted entry.r2Prefix!), body enclave_private -> 403.
  for (const body of [
    validBody({ shard: { shardId: 'shard_unknown' } }),
    validBody({ shard: { shardId: 'shard_priv' } }),
    validBody({ shard: { shardId: 'shard_0000', r2Prefix: 'shards/%2e%2e/x' } }),
    validBody({ shard: { shardId: 'shard_0000', r2Prefix: 'shards/other' } }),
    validBody({ shard: { shardId: 'shard_derived', r2Prefix: 'shards/wrong/' } }),
    validBody({ shard: { shardId: 'shard_0000', audienceScope: 'enclave_private' } }),
    validBody({ audience_scope: 'enclave_private' }),
  ]) {
    const res = await worker.fetch(
      new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, { method: 'POST', body }),
      baseEnv,
      {},
    );
    assert.equal(res.status, 403, `expected 403 for ${body}`);
  }
  assert.equal(reads.length, 0);

  // Prototype pollution keys rejected and returned object has null prototype.
  const parsed = parseShardAllowlist(allowlist);
  assert.equal(Object.getPrototypeOf(parsed), null);
  for (const badJson of [
    '{"__proto__":{"manifestKey":"a/b.json"}}',
    '{"constructor":{"manifestKey":"a/b.json"}}',
    '{"prototype":{"manifestKey":"a/b.json"}}',
    '{"bad":{"manifestKey":"../x.json"}}',
    '{"bad":{"manifestKey":"a/b/"}}',
  ]) {
    assert.throws(() => parseShardAllowlist(badJson));
  }

  // Missing allowlist fails closed 503.
  assert.equal(
    (
      await worker.fetch(
        new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, {
          method: 'POST',
          body: validBody(),
        }),
        { ROW_SEARCH_BUCKET: bucket },
        {},
      )
    ).status,
    503,
  );

  // Trailing-slash r2Prefix accepted and normalized; SEARCH_BUCKET + MANIFEST_KEY + MAX_SUBREQUESTS forwarded.
  assert.equal(
    (
      await worker.fetch(
        new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, {
          method: 'POST',
          body: validBody(),
        }),
        baseEnv,
        {},
      )
    ).status,
    200,
  );
  assert.deepEqual(seenCalls[0], {
    resolved: {
      shardId: 'shard_0000',
      manifestKey: 'shards/shard_0000/range_manifest.json',
      r2Prefix: 'shards/shard_0000',
    },
    manifestKey: 'shards/shard_0000/range_manifest.json',
    maxSub: '120',
    hasSearchBucket: true,
  });

  // Omitted entry.r2Prefix matches derived manifest directory.
  assert.equal(
    (
      await worker.fetch(
        new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, {
          method: 'POST',
          body: validBody({ shard: { shardId: 'shard_derived', r2Prefix: 'shards/derived/' } }),
        }),
        baseEnv,
        {},
      )
    ).status,
    200,
  );

  // Object-form handler (`{ fetch }`) + hard subrequest-counting proxy capped at MAX_SUBREQUESTS.
  const greedyWorker = createMultiplexedShardWorker({
    async fetch(_req, env) {
      const sb = env.SEARCH_BUCKET as Bucket;
      await sb.get('shards/shard_0000/a.bin');
      await sb.get('shards/shard_0000/a.bin');
      await sb.get('shards/shard_0000/a.bin');
      return Response.json({ ok: true });
    },
  });
  const budgetRes = await greedyWorker.fetch(
    new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, {
      method: 'POST',
      body: validBody(),
    }),
    { ...baseEnv, MAX_SUBREQUESTS: '2' },
    {},
  );
  assert.equal(budgetRes.status, 504);
  assert.deepEqual(await budgetRes.json(), {
    problem: 'interrupted',
    code: 'shard_subrequest_budget',
  });

  // R2-1: Missing ROW_SEARCH_BUCKET fails closed 503 search_unavailable.
  const missingBucketRes = await greedyWorker.fetch(
    new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, {
      method: 'POST',
      body: validBody(),
    }),
    {
      ROW_SEARCH_BUCKET: undefined as unknown as Bucket,
      SHARD_MANIFEST_ALLOWLIST_JSON: allowlist,
    },
    {},
  );
  assert.equal(missingBucketRes.status, 503);
  assert.deepEqual(await missingBucketRes.json(), {
    problem: 'broken',
    code: 'search_unavailable',
  });

  // R2-1: Same raw ROW_SEARCH_BUCKET yields identical stable proxy reference (WeakMap bucketIds)
  // while concurrent overlapping requests enforce independent AsyncLocalStorage subrequest budgets.
  const seenBuckets: Bucket[] = [];
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const firstReady = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  let reqSeq = 0;
  const concurrentWorker = createMultiplexedShardWorker({
    async fetch(_req, env) {
      const id = (reqSeq += 1);
      const sb = env.SEARCH_BUCKET as Bucket;
      seenBuckets.push(sb);
      await sb.get('shards/shard_0000/a.bin');
      if (id === 1) {
        firstStarted();
        await firstGate;
      }
      await sb.get('shards/shard_0000/a.bin');
      return Response.json({ ok: true, id });
    },
  });
  const p1 = concurrentWorker.fetch(
    new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, {
      method: 'POST',
      body: validBody(),
    }),
    { ...baseEnv, MAX_SUBREQUESTS: '2' },
    {},
  );
  await firstReady;
  const p2 = concurrentWorker.fetch(
    new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, {
      method: 'POST',
      body: validBody(),
    }),
    { ...baseEnv, MAX_SUBREQUESTS: '2' },
    {},
  );
  const r2 = await p2;
  releaseFirst();
  const r1 = await p1;
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(seenBuckets.length, 2);
  assert.strictEqual(seenBuckets[0], seenBuckets[1]);
});
