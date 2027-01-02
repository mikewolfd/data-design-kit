import assert from 'node:assert/strict';
import test from 'node:test';
import { withBlockGraph } from '../../search-server/block-graph';
import { searchGraphWorker, type Bucket, type Env } from '../../search-server/serve';
import {
  graphAnalytics,
  normalizeAnalyticsFloatFields,
  publicGraphResult,
  SHEAF_AUDIT_REQUEST_BYTES,
  validAnalytics,
} from '../../src/lib/graph-analytics';
import { POST as apiGraphPost } from '../../src/pages/api/graph';
import { setTestPlatformContainer } from '../../src/server/container';
import type { CatalogSnapshot } from '../../src/domain/types';

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const DIGEST_C = 'c'.repeat(64);

function makeGraphManifest(capabilities: string[] = ['graph_paths'], extra: Record<string, unknown> = {}) {
  return {
    schema_version: 'ddk-search-graph-v2',
    catalog: 'civic',
    catalogSha256: DIGEST_A,
    capabilities,
    planes: {
      search: [],
      exactKeys: [],
      graph: {
        index: DIGEST_B,
        nodes: 4,
        edges: 4,
        nodeTables: [],
        edgeTypes: [{ id: 'mentions' }],
      },
    },
    ...extra,
  };
}

function makeBucket(files: Record<string, unknown>) {
  const gets: string[] = [];
  const bucket: Bucket = {
    async get(key) {
      gets.push(key);
      if (!Object.prototype.hasOwnProperty.call(files, key)) return null;
      return { json: async () => files[key] };
    },
  };
  return { bucket, gets };
}

const SAMPLE_LOOP_REPORT = {
  is_consistent: false,
  bridge_count: 1,
  bcc_count: 1,
  max_holonomy_energy: 2.0,
  contradicted_edges: [0],
  contradicted_cycles: [[0, 1, 2]],
};

const SAMPLE_CYCLE_REPORT = {
  is_consistent: true,
  energy: 0.0,
};

test('capabilitiesPayload forwards releaseDigest and memberCatalogShas (top-level + planes.superIndex) and preserves them in all-titles reload', async () => {
  const memberShas = { bills: DIGEST_B, hearings: DIGEST_C };
  const allTitlesManifest = {
    schemaVersion: 'fs-all-titles-superindex-v1',
    audienceScope: 'public',
    releaseDigest: DIGEST_A,
    memberCatalogShas: memberShas,
    planes: {
      superIndex: {
        audienceScope: 'public',
      },
    },
  };
  const badMemberManifest = makeGraphManifest(['graph_paths'], {
    releaseDigest: 'not-a-digest',
    memberCatalogShas: { bills: 'bad-sha' },
  });
  const protoMemberManifest = makeGraphManifest(['graph_paths'], {
    releaseDigest: DIGEST_A,
    memberCatalogShas: JSON.parse('{"__proto__":"' + DIGEST_B + '","bills":"' + DIGEST_C + '"}'),
  });
  const { bucket } = makeMemoryWithAllTitles({
    'all-titles/current.json': allTitlesManifest,
    'civic/current.json': badMemberManifest,
    'proto/current.json': protoMemberManifest,
  });
  const worker = searchGraphWorker({
    capabilities: ['hybrid', 'graph_paths'],
    searchV2: async () => ({ rows: [] }),
    graphPaths: async () => ({ paths: [] }),
  });
  const env: Env = { ROW_SEARCH_BUCKET: bucket };

  const res = await worker.fetch(new Request('https://rows.example/all-titles/capabilities'), env, {});
  assert.equal(res.status, 200);
  const caps = (await res.json()) as Record<string, any>;
  assert.equal(caps.releaseDigest, DIGEST_A);
  assert.deepEqual(caps.memberCatalogShas, memberShas);
  assert.deepEqual(caps.planes.superIndex, {
    releaseDigest: DIGEST_A,
    memberCatalogShas: memberShas,
  });

  // Invalid releaseDigest and memberCatalogShas are omitted fail-closed.
  const badCaps = (await (
    await worker.fetch(new Request('https://rows.example/civic/capabilities'), env, {})
  ).json()) as Record<string, any>;
  assert.equal(badCaps.releaseDigest, undefined);
  assert.equal(badCaps.memberCatalogShas, undefined);
  assert.equal(badCaps.planes.superIndex, undefined);

  // Forbidden __proto__ key omits memberCatalogShas while keeping valid releaseDigest.
  const protoCaps = (await (
    await worker.fetch(new Request('https://rows.example/proto/capabilities'), env, {})
  ).json()) as Record<string, any>;
  assert.equal(protoCaps.releaseDigest, DIGEST_A);
  assert.equal(protoCaps.memberCatalogShas, undefined);
  assert.deepEqual(protoCaps.planes.superIndex, { releaseDigest: DIGEST_A });
});

function makeMemoryWithAllTitles(files: Record<string, unknown>) {
  return makeBucket(files);
}

test('serve.ts wires graph_sheaf_audit (graphSheafAudit + sheafAudit alias), advertises on public v2 graph manifests, and blocks non-public requests before R2 I/O', async () => {
  const { bucket, gets } = makeBucket({
    'civic/current.json': makeGraphManifest(['graph_paths']),
    'priv/current.json': makeGraphManifest(['graph_paths'], { audienceScope: 'enclave_private' }),
  });
  const env: Env = { ROW_SEARCH_BUCKET: bucket };
  const calls: string[] = [];

  // 1. Canonical graphSheafAudit method auto-advertises graph_sheaf_audit even without manifest declaring it.
  const worker = searchGraphWorker({
    capabilities: ['graph_paths', 'graph_sheaf_audit'],
    graphPaths: async () => ({ paths: [] }),
    graphSheafAudit: async (_b, _m, req) => {
      calls.push('graphSheafAudit');
      return Array.isArray(req.transports) ? SAMPLE_CYCLE_REPORT : SAMPLE_LOOP_REPORT;
    },
  });

  const caps = (await (
    await worker.fetch(new Request('https://rows.example/civic/capabilities'), env, {})
  ).json()) as { capabilities: string[] };
  assert.ok(caps.capabilities.includes('graph_sheaf_audit'));

  // Loop mode.
  const loopRes = await worker.fetch(
    new Request('https://rows.example/civic/graph/sheaf-audit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        num_nodes: 3,
        dim: 2,
        tol: 1e-6,
        edges: [
          { u: 0, v: 1, transport: { kind: 'householder', v: [1, 0] } },
          { u: 1, v: 2, transport: { kind: 'identity' } },
          { u: 2, v: 0, transport: { kind: 'identity' } },
        ],
      }),
    }),
    env,
    {},
  );
  assert.equal(loopRes.status, 200);
  assert.deepEqual(await loopRes.json(), SAMPLE_LOOP_REPORT);

  // Cycle mode.
  const cycleRes = await worker.fetch(
    new Request('https://rows.example/civic/graph/sheaf-audit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        dim: 2,
        probe: [1, 0],
        transports: [{ kind: 'identity' }],
      }),
    }),
    env,
    {},
  );
  assert.equal(cycleRes.status, 200);
  assert.deepEqual(await cycleRes.json(), SAMPLE_CYCLE_REPORT);
  assert.deepEqual(calls, ['graphSheafAudit', 'graphSheafAudit']);

  // 2. Legacy alias `sheafAudit` works identically.
  const aliasWorker = searchGraphWorker({
    capabilities: ['graph_paths', 'graph_sheaf_audit'],
    graphPaths: async () => ({ paths: [] }),
    sheafAudit: async () => {
      calls.push('sheafAudit');
      return SAMPLE_LOOP_REPORT;
    },
  });
  const aliasRes = await aliasWorker.fetch(
    new Request('https://rows.example/civic/graph/sheaf-audit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ num_nodes: 2, dim: 1, edges: [] }),
    }),
    env,
    {},
  );
  assert.equal(aliasRes.status, 200);
  assert.equal(calls.at(-1), 'sheafAudit');

  // 3. 403 disclosure_refused strictly BEFORE R2 I/O.
  const getsBefore = gets.length;
  const r403 = await worker.fetch(
    new Request('https://rows.example/civic/graph/sheaf-audit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        num_nodes: 1,
        dim: 1,
        edges: [],
        audienceScope: 'enclave_private',
      }),
    }),
    env,
    {},
  );
  assert.equal(r403.status, 403);
  assert.equal(gets.length, getsBefore);

  // Non-public manifest refuses capabilities/sheaf-audit with 403.
  const privRes = await worker.fetch(
    new Request('https://rows.example/priv/graph/sheaf-audit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ num_nodes: 1, dim: 1, edges: [] }),
    }),
    env,
    {},
  );
  assert.equal(privRes.status, 403);

  // 4. withBlockGraph bridges graph_sheaf_audit without requiring blockShards.
  const seenPaths: string[] = [];
  const bridged = withBlockGraph(
    {
      capabilities: ['graph_paths'],
      graphPaths: async () => ({ paths: [] }),
    },
    () => ({
      clearCache() {},
      async fetch(req) {
        seenPaths.push(new URL(req.url).pathname);
        return Response.json(SAMPLE_CYCLE_REPORT);
      },
    }),
  );
  assert.ok(typeof bridged !== 'function' && bridged.capabilities?.includes('graph_sheaf_audit'));
  const bridgedWorker = searchGraphWorker(bridged);
  const brRes = await bridgedWorker.fetch(
    new Request('https://rows.example/civic/graph/sheaf-audit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dim: 2, transports: [{ kind: 'identity' }] }),
    }),
    env,
    {},
  );
  assert.equal(brRes.status, 200);
  assert.deepEqual(seenPaths, ['/civic/graph/sheaf-audit']);
});

test('/api/graph action=sheaf-audit unwraps { $number } floats, allows up to 512 KiB bodies, and validates negative controls', async () => {
  const tool = graphAnalytics.find((t) => t.capability === 'graph_sheaf_audit')!;
  assert.ok(tool);

  // Negative controls on schema validation and publicGraphResult allowlist.
  for (const bad of [
    { num_nodes: 2, dim: 2, edges: [], transports: [] },
    { num_nodes: 2, dim: 2, edges: [{ u: 0, v: 2, transport: { kind: 'identity' } }] },
    { num_nodes: 2, dim: 2, edges: [{ u: 0, v: 1, transport: { kind: 'householder', v: [1] } }] },
    { num_nodes: 2, dim: 2, edges: [{ u: 0, v: 1, transport: { kind: 'householder', v: [1, 0], scale: 0 } }] },
    { num_nodes: 2, dim: 2, tol: -0.1, edges: [] },
    { dim: 2, transports: [{ kind: 'identity', v: [1, 0] }] },
    { dim: 2, transports: [], extraField: 1 },
  ]) {
    assert.equal(validAnalytics(tool, bad), false, JSON.stringify(bad));
  }
  const normalized = normalizeAnalyticsFloatFields(tool, {
    dim: 2,
    tol: { $number: '0.001' },
    probe: [{ $number: '0.5' }, { $number: '-0.5' }],
    transports: [{ kind: 'householder', v: [{ $number: '1.0' }, { $number: '0.0' }], scale: { $number: '2.0' } }],
  });
  assert.equal(validAnalytics(tool, normalized), true);
  assert.deepEqual(
    publicGraphResult('graph_sheaf_audit', { ...SAMPLE_LOOP_REPORT, leakedSecret: 'drop' }),
    SAMPLE_LOOP_REPORT,
  );
  assert.equal(
    publicGraphResult('graph_sheaf_audit', { ...SAMPLE_CYCLE_REPORT, audienceScope: 'enclave_private' }),
    undefined,
  );

  // End-to-end /api/graph action='sheaf-audit'.
  const snapshot = {
    id: 'civic',
    title: 'Civic',
    audience: 'public',
    identity: { catalogSha256: DIGEST_A, lockSha256: DIGEST_B },
    catalog: { id: 'civic', datasets: [] },
  } as unknown as CatalogSnapshot;
  let capturedArgs: Record<string, unknown> | undefined;
  let snapCalls = 0;
  setTestPlatformContainer({
    catalogService: {
      snapshot: async () => {
        snapCalls += 1;
        return snapshot;
      },
    },
    graphQuery: {
      analytics: async (capability: string, args: Record<string, unknown>) => {
        assert.equal(capability, 'graph_sheaf_audit');
        capturedArgs = args;
        return { catalog: 'civic', catalogSha256: DIGEST_A, ...SAMPLE_LOOP_REPORT };
      },
    },
  } as any);
  try {
    // Include > 64 KiB valid payload (within SHEAF_AUDIT_REQUEST_BYTES) with fractional floats.
    const bigEdges = Array.from({ length: 1_200 }, (_, i) => ({
      u: i % 10,
      v: (i + 1) % 10,
      transport: { kind: 'householder', v: [0.6, 0.8] },
    }));
    const rawBody = JSON.stringify({
      catalogId: 'civic',
      action: 'sheaf-audit',
      num_nodes: 10,
      dim: 2,
      tol: 0.0001,
      edges: bigEdges,
    });
    assert.ok(rawBody.length > 64 * 1024 && rawBody.length < SHEAF_AUDIT_REQUEST_BYTES);
    const okRes = await apiGraphPost({
      request: new Request('https://viewer.example/api/graph', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: rawBody,
      }),
      locals: {},
    } as any);
    assert.equal(okRes.status, 200);
    assert.equal((capturedArgs?.tol as number), 0.0001);
    assert.equal(((capturedArgs?.edges as any[])[0].transport.v as number[])[0], 0.6);

    // 403 disclosure_refused strictly before snapshot().
    const before = snapCalls;
    const r403 = await apiGraphPost({
      request: new Request('https://viewer.example/api/graph', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          catalogId: 'civic',
          action: 'sheaf-audit',
          num_nodes: 1,
          dim: 1,
          edges: [],
          audienceScope: 'enclave_private',
        }),
      }),
      locals: {},
    } as any);
    assert.equal(r403.status, 403);
    assert.equal(snapCalls, before);
  } finally {
    setTestPlatformContainer(undefined);
  }
});
