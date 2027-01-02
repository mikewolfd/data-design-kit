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
import { GraphQueryClient } from '../../src/server/graph-query';
import { ASSEMBLY } from '../../src/server/shared';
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
  n_nodes: 3,
  n_edges: 3,
  bridge_count: 0,
  bcc_count: 1,
  fundamental_cycles_checked: 1,
  max_holonomy_energy: 2.0,
  max_norm_drift: 1.11e-16,
  is_consistent: false,
  contradicted_edges: [2],
  cycle_witnesses: [
    {
      edge_idx: 2,
      u: 2,
      v: 0,
      energy: 2.0,
      contradicted: true,
      worst_axis: 0,
    },
  ],
  contradicted_cycles: [
    {
      edge_idx: 2,
      u: 2,
      v: 0,
      energy: 2.0,
      contradicted: true,
      worst_axis: 0,
    },
  ],
  witnesses_truncated: false,
};

const SAMPLE_CYCLE_REPORT = {
  dim: 2,
  energy: 0.0,
  is_consistent: true,
  mode: 'single_probe',
  tol: 1e-9,
  transport_count: 1,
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
  const conflictManifest = makeGraphManifest(['graph_paths'], {
    releaseDigest: DIGEST_A,
    memberCatalogShas: { bills: DIGEST_B },
    planes: {
      search: [],
      exactKeys: [],
      superIndex: {
        releaseDigest: DIGEST_C,
        memberCatalogShas: { bills: DIGEST_C },
      },
    },
  });
  const badTopFallbackManifest = makeGraphManifest(['graph_paths'], {
    releaseDigest: 'invalid-top',
    memberCatalogShas: { bills: 'invalid-sha' },
    planes: {
      search: [],
      exactKeys: [],
      superIndex: {
        releaseDigest: DIGEST_A,
        memberCatalogShas: { bills: DIGEST_B },
      },
    },
  });
  const { bucket } = makeMemoryWithAllTitles({
    'all-titles/current.json': allTitlesManifest,
    'civic/current.json': badMemberManifest,
    'proto/current.json': protoMemberManifest,
    'conflict/current.json': conflictManifest,
    'fallback/current.json': badTopFallbackManifest,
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

  // Conflicting top-level vs planes.superIndex releaseDigest/memberCatalogShas fail closed.
  const conflictCaps = (await (
    await worker.fetch(new Request('https://rows.example/conflict/capabilities'), env, {})
  ).json()) as Record<string, any>;
  assert.equal(conflictCaps.releaseDigest, undefined);
  assert.equal(conflictCaps.memberCatalogShas, undefined);
  assert.equal(conflictCaps.planes.superIndex, undefined);

  // Invalid top-level must NOT fall back to planes.superIndex.
  const fallbackCaps = (await (
    await worker.fetch(new Request('https://rows.example/fallback/capabilities'), env, {})
  ).json()) as Record<string, any>;
  assert.equal(fallbackCaps.releaseDigest, undefined);
  assert.equal(fallbackCaps.memberCatalogShas, undefined);
  assert.equal(fallbackCaps.planes.superIndex, undefined);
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

  // 4. withBlockGraph must NOT synthesize or advertise graph_sheaf_audit when the engine lacks it.
  const bridged = withBlockGraph(
    {
      capabilities: ['graph_paths'],
      graphPaths: async () => ({ paths: [] }),
    },
    () => ({
      clearCache() {},
      async fetch() {
        return Response.json(SAMPLE_CYCLE_REPORT);
      },
    }),
  );
  assert.ok(typeof bridged !== 'function' && !bridged.capabilities?.includes('graph_sheaf_audit'));
  assert.equal((bridged as Record<string, unknown>).graphSheafAudit, undefined);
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
  assert.equal(brRes.status, 501);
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
    publicGraphResult('graph_sheaf_audit', {
      ...SAMPLE_LOOP_REPORT,
      leakedSecret: 'drop',
      cycle_witnesses: [{ ...SAMPLE_LOOP_REPORT.cycle_witnesses[0], extra: 'drop' }],
    }),
    SAMPLE_LOOP_REPORT,
  );
  assert.deepEqual(
    publicGraphResult('graph_sheaf_audit', { ...SAMPLE_CYCLE_REPORT, extra: 'drop' }),
    SAMPLE_CYCLE_REPORT,
  );
  assert.equal(
    publicGraphResult('graph_sheaf_audit', {
      ...SAMPLE_LOOP_REPORT,
      contradicted_cycles: [[0, 1, 2]],
    }),
    undefined,
  );
  assert.equal(
    publicGraphResult('graph_sheaf_audit', {
      ...SAMPLE_CYCLE_REPORT,
      mode: 'unknown_mode',
    }),
    undefined,
  );
  assert.equal(
    publicGraphResult('graph_sheaf_audit', { ...SAMPLE_CYCLE_REPORT, audienceScope: 'enclave_private' }),
    undefined,
  );
  // Truncation over 64 KiB sets witnesses_truncated=true.
  const hugeWitnesses = Array.from({ length: 1_500 }, (_, i) => ({
    edge_idx: i % 100,
    u: i % 10,
    v: (i + 1) % 10,
    energy: 1.5,
    contradicted: true,
    worst_axis: 0,
  }));
  const truncatedLoop = publicGraphResult('graph_sheaf_audit', {
    ...SAMPLE_LOOP_REPORT,
    cycle_witnesses: hugeWitnesses,
    contradicted_cycles: hugeWitnesses,
    witnesses_truncated: false,
  }) as Record<string, any>;
  assert.ok(truncatedLoop);
  assert.equal(truncatedLoop.witnesses_truncated, true);
  assert.equal(truncatedLoop.truncated, true);

  // Real GraphQueryClient.analytics end-to-end against serve.ts.
  const { bucket: clientBucket } = makeBucket({
    'civic/current.json': makeGraphManifest(['graph_paths', 'graph_sheaf_audit'], {
      planes: {
        search: [],
        exactKeys: [],
        graph: {
          index: DIGEST_B,
          nodes: 3,
          edges: 3,
          nodeTables: [
            {
              dataset: 'entities',
              datasetId: 'urn:entities',
              key: ['id'],
              edgeColumns: [],
            },
          ],
          edgeTypes: [{ id: 'mentions' }],
        },
      },
    }),
  });
  const clientWorker = searchGraphWorker({
    capabilities: ['graph_paths', 'graph_sheaf_audit'],
    graphPaths: async () => ({ paths: [] }),
    graphSheafAudit: async () => SAMPLE_LOOP_REPORT,
  });
  const client = new GraphQueryClient({
    fetchImpl: async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return clientWorker.fetch(req, { ROW_SEARCH_BUCKET: clientBucket }, {});
    },
  });
  const clientSnapshot = {
    id: 'civic',
    title: 'Civic',
    audience: 'public',
    graphIndexUrl: 'https://rows.example/civic',
    identity: { catalogSha256: DIGEST_A, lockSha256: DIGEST_B },
    catalog: {
      id: 'civic',
      datasets: [
        {
          id: 'urn:entities',
          alias: 'entities',
          keyColumns: ['id'],
          disclosure: 'disclosed',
        },
      ],
      extensions: {
        [ASSEMBLY]: {
          disclosedDefinitionPaths: {
            entities: [[{ field: 'id' }]],
          },
        },
      },
    },
    definitions: {
      entities: { properties: [{ name: 'id', logicalType: 'string' }] },
    },
  } as unknown as CatalogSnapshot;
  const clientRes = await client.analytics(
    'graph_sheaf_audit',
    {
      num_nodes: 3,
      dim: 2,
      edges: [
        { u: 0, v: 1, transport: { kind: 'householder', v: [1, 0] } },
        { u: 1, v: 2, transport: { kind: 'identity' } },
        { u: 2, v: 0, transport: { kind: 'identity' } },
      ],
    },
    { snapshot: clientSnapshot, audience: 'public' },
  );
  assert.equal(clientRes.is_consistent, false);
  assert.equal(clientRes.n_nodes, 3);
  assert.equal(clientRes.witnesses_truncated, false);
  assert.deepEqual(clientRes.cycle_witnesses, SAMPLE_LOOP_REPORT.cycle_witnesses);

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
