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
} from '../../search-server/shard-worker';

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

test('resolveCatalogRegistryConfig validates safe prefixes, JSON shape, and audience scope', () => {
  const { bucket } = makeCountingBucket({});
  const ok = resolveCatalogRegistryConfig({
    ROW_SEARCH_BUCKET: bucket,
    CATALOG_ROOT_PREFIX: 'atlas',
    CATALOG_REGISTRY_JSON: JSON.stringify({
      peer: { prefix: 'atlas/peer', directoryUrl: 'graph_blocks/graph_block_shards.json' },
      closed: { audienceScope: 'enclave_private' },
    }),
  });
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
  ]) {
    assert.throws(() => resolveCatalogRegistryConfig(badEnv));
  }
});

test('searchGraphWorker forwards catalogRegistry/catalogRootPrefix and blocks enclave_private before R2', async () => {
  const seenFactoryCalls: Array<{
    catalogRegistry?: Record<string, unknown>;
    catalogRootPrefix?: string;
  }> = [];
  const captured: Array<{ catalogRegistry?: unknown; catalogRootPrefix?: unknown }> = [];

  const makeEngine = (opts?: {
    catalogRegistry?: Record<string, unknown>;
    catalogRootPrefix?: string;
  }): SearchGraphWorkerEngine => {
    if (opts) seenFactoryCalls.push(opts);
    return {
      capabilities: ['sparse', 'graph_neighbors'],
      async graphNeighbors(_bucket, _manifest, _req, ctx) {
        captured.push({
          catalogRegistry: ctx.catalogRegistry,
          catalogRootPrefix: ctx.catalogRootPrefix,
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
  });

  // 1. Direct request to enclave_private catalog returns 403 disclosure_refused with 0 R2 reads.
  const privBucket = makeCountingBucket({ 'secret/current.json': MANIFEST_V2 });
  const privRes = await worker.fetch(
    new Request('https://index.example/secret/graph/neighbors', {
      method: 'POST',
      body: JSON.stringify({ node: { dataset: 'vessels', key: ['v1'] } }),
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

  // 2. Public request forwards catalogRegistry/catalogRootPrefix to factory + workerCtx and caches instance.
  const pubBucket = makeCountingBucket({ 'harbor/current.json': MANIFEST_V2 });
  const env = {
    ROW_SEARCH_BUCKET: pubBucket.bucket,
    CATALOG_REGISTRY_JSON: registryJson,
    CATALOG_ROOT_PREFIX: 'atlas',
  };
  const req1 = new Request('https://index.example/harbor/graph/neighbors', {
    method: 'POST',
    body: JSON.stringify({ node: { dataset: 'vessels', key: ['v1'] } }),
  });
  const req2 = new Request('https://index.example/harbor/graph/neighbors', {
    method: 'POST',
    body: JSON.stringify({ node: { dataset: 'vessels', key: ['v1'] } }),
  });
  assert.equal((await worker.fetch(req1, env, {})).status, 200);
  assert.equal((await worker.fetch(req2, env, {})).status, 200);
  assert.equal(seenFactoryCalls.length, 1);
  assert.equal(seenFactoryCalls[0]!.catalogRootPrefix, 'atlas');
  assert.equal(captured[0]?.catalogRootPrefix, 'atlas');
  assert.deepEqual(captured[0]?.catalogRegistry, {
    peer: { prefix: 'atlas/peer' },
    secret: { audienceScope: 'enclave_private' },
  });
});

test('createMultiplexedShardWorker enforces allowlist, safe paths, and 403-before-413/R2', async () => {
  const { bucket, reads } = makeCountingBucket({});
  const seenResolved: Array<{ shardId: string; manifestKey: string; r2Prefix?: string }> = [];
  const worker = createMultiplexedShardWorker(async (_req, _env, _ctx, resolved) => {
    seenResolved.push(resolved);
    return Response.json({ ok: true, resolved });
  });
  const allowlist = JSON.stringify({
    shard_0000: {
      manifestKey: 'shards/shard_0000/range_manifest.json',
      r2Prefix: 'shards/shard_0000',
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
      shard: { shardId: 'shard_0000', r2Prefix: 'shards/shard_0000' },
      topK: 10,
      ...overrides,
    });

  // Wrong path / method.
  assert.equal(
    (await worker.fetch(new Request('https://shard.internal/other', { method: 'POST' }), baseEnv, {})).status,
    404,
  );
  assert.equal(
    (await worker.fetch(new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, { method: 'GET' }), baseEnv, {})).status,
    405,
  );

  // 403 strictly before 413 on non-public request scope.
  const bigRes = await worker.fetch(
    new Request(`https://shard.internal${SHARD_SEARCH_PATH}?audience_scope=enclave_private`, {
      method: 'POST',
      body: 'x'.repeat(MAX_SHARD_REQUEST_BYTES + 10),
    }),
    baseEnv,
    {},
  );
  assert.equal(bigRes.status, 403);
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

  // Unlisted shard, enclave_private allowlist entry, traversal prefix, mismatched prefix, body enclave_private -> 403.
  for (const body of [
    validBody({ shard: { shardId: 'shard_unknown' } }),
    validBody({ shard: { shardId: 'shard_priv' } }),
    validBody({ shard: { shardId: 'shard_0000', r2Prefix: 'shards/%2e%2e/x' } }),
    validBody({ shard: { shardId: 'shard_0000', r2Prefix: 'shards/other' } }),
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

  // Missing / bad allowlist fails closed 503.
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
  assert.throws(() => parseShardAllowlist('{"bad":{"manifestKey":"../x.json"}}'));

  // Valid request succeeds with allowlisted manifestKey.
  const okRes = await worker.fetch(
    new Request(`https://shard.internal${SHARD_SEARCH_PATH}`, {
      method: 'POST',
      body: validBody(),
    }),
    baseEnv,
    {},
  );
  assert.equal(okRes.status, 200);
  assert.deepEqual(seenResolved, [
    {
      shardId: 'shard_0000',
      manifestKey: 'shards/shard_0000/range_manifest.json',
      r2Prefix: 'shards/shard_0000',
    },
  ]);
});
