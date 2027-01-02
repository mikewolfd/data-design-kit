/**
 * Wave 3A graph tests: unlocked graph_rpq, graph_macro, graph_audit, graph_witness_pack routes
 * across graphAnalytics, serve.ts (with ddk_engine_core.mjs legacy aliases), block-graph.ts,
 * /api/graph, GraphQueryClient (including additive graph_hodge_cut mode='subgraph'), and MCP_GRAPH_TOOLS.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { withBlockGraph } from '../../search-server/block-graph';
import {
  searchGraphEntrypoints,
  searchGraphWorker,
  type Bucket,
  type Env,
} from '../../search-server/serve';
import {
  COMPACT_GRAPH_RESPONSE_BYTES,
  graphAnalytics,
  publicGraphResult,
  validAnalytics,
} from '../../src/lib/graph-analytics';
import { POST as apiGraphPost } from '../../src/pages/api/graph';
import { handleMcpRequest, MCP_GRAPH_TOOLS, type McpDeps } from '../../src/pages/api/mcp';
import { GraphQueryClient } from '../../src/server/graph-query';
import { isCacheablePayload } from '../../src/server/edge-cache';
import { ASSEMBLY } from '../../src/server/shared';
import type { CatalogSnapshot } from '../../src/domain/types';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

function jsonPost(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const SAMPLE_DISPLAY_PROV = {
  tier: 'DERIVED' as const,
  badgeLabel: 'Linked from records',
  label: 'Derived integrity audit',
  showInDefaultCitizenUi: true,
  publishableAsFact: false,
  caveat: 'Verify underlying records before citing.',
  hypothesisBleedCount: 0,
};

const SAMPLE_RPQ_RES = {
  status: 'matched',
  highestTier: 'asserted',
  witness: {
    nodeIds: [1, 2, 3],
    edgePreds: [4, 5],
    edgeTiers: ['asserted', 'asserted'],
    witnessTier: 'asserted',
    hopCount: 2,
    epochIntersection: { start: 2020, end: 2026 },
    truncated: false,
  },
  truncated: false,
  visitedStates: 4,
  assertedEvictions: 0,
  droppedLowTier: 1,
  revokedMasked: 0,
  edgesScanned: 12,
  wavesExpanded: 2,
  dirGets: 1,
  adjGets: 2,
};

const SAMPLE_MACRO_RES = {
  provenance_tier: 'HYPOTHESIS_SIGNAL',
  atlas_source: 'fsma_macro_atlas',
  atlas_live_compatible: true,
  stpgc_beta1_invariant: true,
  nodes: 100,
  edges: 200,
  num_supernodes: 2,
  num_super_edges: 1,
  sort_by: 'surprise',
  top_k: 20,
  stpgc: { beta1: 0 },
  supernodes: [
    {
      comm_id: 1,
      node_count: 50,
      internal_edges: 80,
      cut_edges: 10,
      ext_super_neighbors: 1,
      max_k_core: 4,
      mean_k_core: 2.5,
      conflict_edges: 1,
      conflict_density: 0.01,
      curl_energy: 0.2,
      curl_energy_per_edge: 0.002,
      curl_all_frac: 0.1,
      bridge_entropy: 0.5,
      temporal_burst: 0.3,
      surprise_score: 2.1,
      density: 0.06,
      flags: 0,
      sample_nodes: [1, 2, 3],
    },
  ],
  super_edges: [{ src_comm: 1, dst_comm: 2, edge_count: 10, flags: 1 }],
  super_edges_total: 1,
  global_predicate_pills: [{ predicate: 4, count: 80 }],
  global_churn_pills: [{ sample_nodes: [1, 2] }],
};

const SAMPLE_AUDIT_RES = {
  schema_version: 'ddk-graph-audit-v1',
  provenance_tier: 'DERIVED',
  displayProvenance: SAMPLE_DISPLAY_PROV,
  sheafConflictCycles: 2,
  bitemporalGluingObstructions: 1,
  summary: { ok: true },
};

const SAMPLE_WITNESS_RES = {
  schema_version: 'ddk-witness-pack-v1',
  effective_provenance_tier: 'ASSERTED',
  displayProvenance: { ...SAMPLE_DISPLAY_PROV, tier: 'ASSERTED', publishableAsFact: true },
  provenanceSemiring: { kind: 'min_tier' },
  withholdingGate: { withheldCount: 0 },
  items: [{ nodeId: 1, label: 'Bill HR 1' }],
  rendered: '# Witness Pack',
};

function makeGraphManifest(caps: string[]) {
  return {
    schema_version: 'ddk-search-graph-v2' as const,
    catalog: 'urn:civic',
    catalogSha256: SHA_A,
    capabilities: caps,
    planes: {
      graph: {
        index: SHA_B,
        nodes: 10,
        edges: 20,
        nodeTables: [{ dataset: 'bills', datasetId: 'urn:bills', key: ['id'], edgeColumns: [] }],
        edgeTypes: [{ id: 'cites', link: {} }],
      },
    },
  };
}

function makeGraphSnapshot(): CatalogSnapshot {
  return {
    id: 'civic',
    title: 'Civic',
    audience: 'public',
    graphIndexUrl: 'https://rows.example/civic',
    identity: { catalogSha256: SHA_A, lockSha256: SHA_C },
    catalog: {
      id: 'urn:civic',
      version: '1',
      project: { id: 'Civic', version: '1' },
      audience: 'public',
      datasets: [
        {
          id: 'urn:bills',
          alias: 'bills',
          title: 'Bills',
          role: 'primary',
          origin: 'official',
          withheldColumns: [],
        },
        {
          id: 'urn:secret',
          alias: 'secret',
          title: 'Secret',
          role: 'primary',
          origin: 'official',
          disclosure: 'withheld',
          withheldColumns: ['id'],
        },
      ],
      identities: [{ dataset: 'bills', kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
      versions: [{ dataset: 'bills', id: 'v1', retention: 'present' }],
      representations: [{ id: 'r1', version: 'v1', availability: 'available' }],
      releases: [],
      selections: [],
      relationships: [{ id: 'cites', source: { dataset: 'bills' }, target: { dataset: 'bills' } }],
      recipes: [],
      extensions: {
        [ASSEMBLY]: {
          datasetDefinitions: { bills: { properties: [{ name: 'id', logicalType: 'string' }] } },
          disclosedDefinitionPaths: { bills: [[{ field: 'id' }]] },
        },
      },
    },
    definitions: { bills: { properties: [{ name: 'id', logicalType: 'string' }] } },
    report: { status: 'not_run' },
    capabilities: { read: false },
  } as unknown as CatalogSnapshot;
}

test('graphAnalytics registers all 4 unlocked routes, enforces strict schemas, rejects revoked tier, and caps audit/witness-pack at 64 KiB', () => {
  const names = graphAnalytics.map((entry) => entry.capability);
  for (const cap of ['graph_rpq', 'graph_macro', 'graph_audit', 'graph_witness_pack']) {
    assert.ok(names.includes(cap as never), `missing ${cap}`);
    assert.ok(MCP_GRAPH_TOOLS.some((tool) => tool.name === `catalog_${cap}`));
  }

  const rpq = graphAnalytics.find((t) => t.capability === 'graph_rpq')!;
  assert.equal(
    validAnalytics(rpq, {
      startNode: 1,
      targetNode: 2,
      chainPredicates: [4, { predicates: [5, 6], quantifier: 'plus' }],
      minTier: 'asserted',
      epochWindow: { start: 2020, end: 2025 },
    }),
    true,
  );
  assert.equal(
    validAnalytics(rpq, {
      startNode: 1,
      targetNode: 2,
      numStates: 3,
      startMask: 1,
      acceptMask: 4,
      transitions: { '7': '0x0f' },
    }),
    true,
  );
  // Planted negative controls.
  assert.equal(
    validAnalytics(rpq, { startNode: 1, targetNode: 2, chainPredicates: [4], minTier: 'revoked' }),
    false,
  );
  assert.equal(
    validAnalytics(rpq, {
      startNode: 1,
      targetNode: 2,
      chainPredicates: [4],
      numStates: 2,
      startMask: 1,
      acceptMask: 2,
      transitions: { '1': '0x2' },
    }),
    false,
  );
  assert.equal(
    validAnalytics(rpq, {
      startNode: 1,
      targetNode: 2,
      chainPredicates: [4],
      epochWindow: { start: 2025, end: 2025 },
    }),
    false,
  );
  assert.equal(
    validAnalytics(rpq, {
      startNode: 1,
      targetNode: 2,
      chainPredicates: [4],
      minHops: 4,
      maxHops: 2,
    }),
    false,
  );
  assert.equal(
    validAnalytics(rpq, {
      startNode: 1,
      targetNode: 2,
      numStates: 2,
      startMask: 1,
      acceptMask: 2,
      transitions: { '1': 'not-hex' },
    }),
    false,
  );

  // publicGraphResult rejects revoked inside RPQ response.
  assert.equal(
    publicGraphResult('graph_rpq', { ...SAMPLE_RPQ_RES, highestTier: 'revoked' }),
    undefined,
  );
  assert.ok(publicGraphResult('graph_rpq', SAMPLE_RPQ_RES));
  assert.equal(
    publicGraphResult('graph_macro', { ...SAMPLE_MACRO_RES, provenance_tier: 'ASSERTED' }),
    undefined,
  );
  assert.ok(publicGraphResult('graph_macro', SAMPLE_MACRO_RES));

  // 64 KiB cap on graph_audit and graph_witness_pack.
  const hugeAudit = publicGraphResult('graph_audit', {
    ...SAMPLE_AUDIT_RES,
    summary: { blob: 'x'.repeat(80_000) },
  })!;
  assert.equal(hugeAudit.truncated, true);
  assert.equal(hugeAudit.truncated_reason, 'response_budget');
  assert.ok(
    new TextEncoder().encode(JSON.stringify(hugeAudit)).byteLength <= COMPACT_GRAPH_RESPONSE_BYTES,
  );

  const hugeWitness = publicGraphResult('graph_witness_pack', {
    ...SAMPLE_WITNESS_RES,
    rendered: 'y'.repeat(80_000),
  })!;
  assert.equal(hugeWitness.truncated, true);
  assert.ok(
    new TextEncoder().encode(JSON.stringify(hugeWitness)).byteLength <=
      COMPACT_GRAPH_RESPONSE_BYTES,
  );
});

test('serve.ts and block-graph.ts resolve ddk_engine_core.mjs legacy aliases directly without HTTP loopback', async () => {
  const called: string[] = [];
  const manifest = makeGraphManifest([
    'graph_rpq',
    'graph_macro',
    'graph_audit',
    'graph_witness_pack',
    'graph_four_cycle',
    'graph_scout_splits',
    'graph_hodge_cut',
  ]);
  const bucket: Bucket = {
    async get(key) {
      if (key.endsWith('/current.json')) return { json: async () => manifest };
      return null;
    },
  };
  const env: Env = { ROW_SEARCH_BUCKET: bucket };
  const legacyEngine = {
    capabilities: [
      'graph_rpq',
      'graph_macro',
      'graph_audit',
      'graph_witness_pack',
      'graph_four_cycle',
      'graph_scout_splits',
      'graph_hodge_cut',
      'graph_paths',
    ],
    graphPaths: async () => ({ paths: [] }),
    graphRpq: async () => {
      called.push('graphRpq');
      return SAMPLE_RPQ_RES;
    },
    macro: async () => {
      called.push('macro');
      return SAMPLE_MACRO_RES;
    },
    audit: async () => {
      called.push('audit');
      return SAMPLE_AUDIT_RES;
    },
    witnessPack: async () => {
      called.push('witnessPack');
      return SAMPLE_WITNESS_RES;
    },
    fourCycle: async () => {
      called.push('fourCycle');
      return { cycles: [] };
    },
    splits: async () => {
      called.push('splits');
      return { candidates: [] };
    },
    graphHodgeCut: async () => {
      called.push('graphHodgeCut');
      return {
        total_energy: 0,
        cyclic_energy: 0,
        frustration_energy: 0,
        cyclic_fraction: 0,
        method_used: 'empty',
        warnings: [],
        cuts: [],
      };
    },
  };

  // withBlockGraph must NOT wrap methods already present via legacy alias.
  const wrapped = withBlockGraph(legacyEngine, () => {
    throw new Error('block-graph loopback must not be instantiated');
  });
  const worker = searchGraphWorker(wrapped);

  // 403 before validation on all new routes.
  assert.equal(
    (
      await worker.fetch(
        jsonPost('https://rows.example/civic/graph/rpq', {
          audienceScope: 'enclave_private',
          minTier: 'revoked',
        }),
        env,
        {},
      )
    ).status,
    403,
  );

  for (const [path, body] of [
    ['rpq', { startNode: 1, targetNode: 2, chainPredicates: [4] }],
    ['macro', { mode: 'scan', top_k: 5 }],
    ['audit', { audience: 'citizen' }],
    ['witness-pack', { targets: [1, { dataset: 'bills', key: 'B-1' }], format: 'markdown' }],
    [
      'four-cycle',
      { anchors: [1], predicates: [1, 2, 3, 4], directions: ['fwd', 'fwd', 'fwd', 'fwd'] },
    ],
    ['splits', { topK: 5 }],
    ['hodge-cut', { mode: 'raw', nodes: 2, edges: [], method: 'auto', top_k: 1 }],
  ] as const) {
    const res = await worker.fetch(
      jsonPost(`https://rows.example/civic/graph/${path}`, body),
      env,
      {},
    );
    assert.equal(res.status, 200, `expected 200 for ${path}`);
  }
  assert.deepEqual(called, [
    'graphRpq',
    'macro',
    'audit',
    'witnessPack',
    'fourCycle',
    'splits',
    'graphHodgeCut',
  ]);

  // Direct serve.ts rejects hodge-cut mode='subgraph' (expansion runs in GraphQueryClient).
  assert.equal(
    (
      await worker.fetch(
        jsonPost('https://rows.example/civic/graph/hodge-cut', {
          mode: 'subgraph',
          nodeRefs: [
            { dataset: 'bills', key: ['1'] },
            { dataset: 'bills', key: ['2'] },
          ],
          method: 'auto',
          top_k: 3,
        }),
        env,
        {},
      )
    ).status,
    400,
  );
});

test('GraphQueryClient expands graph_hodge_cut mode=subgraph via disclosed neighbors and refuses withheld nodeRefs', async () => {
  const snapshot = makeGraphSnapshot();
  let seenHodgeBody: Record<string, unknown> | undefined;
  const client = new GraphQueryClient({
    service: {
      fetch: async (url, init) => {
        const s = String(url);
        if (s.includes('/capabilities')) {
          return Response.json({
            ...makeGraphManifest(['graph_hodge_cut', 'graph_neighbors']),
            tables: {
              graph: {
                nodeTables: [
                  { dataset: 'bills', datasetId: 'urn:bills', key: ['id'], edgeColumns: [] },
                ],
                edgeTypes: [{ id: 'cites', link: {} }],
              },
            },
          });
        }
        if (s.endsWith('/graph/neighbors')) {
          const req = JSON.parse(String(init?.body)) as { node: { key: string[] } };
          return Response.json({
            catalog: 'urn:civic',
            neighbors:
              req.node.key[0] === '1'
                ? [
                    {
                      edgeId: 'cites',
                      direction: 'out',
                      target: { dataset: 'bills', key: ['2'], external: false },
                      edgeState: { conflict: true },
                      weight: 2,
                    },
                    {
                      edgeId: 'cites',
                      direction: 'out',
                      target: { dataset: 'secret', key: ['9'], external: false },
                      weight: 1,
                    },
                  ]
                : [],
            more: false,
            unread: false,
          });
        }
        if (s.endsWith('/graph/hodge-cut')) {
          seenHodgeBody = JSON.parse(String(init?.body));
          return Response.json({
            catalog: 'urn:civic',
            total_energy: 1,
            cyclic_energy: 0.5,
            frustration_energy: 0.5,
            cyclic_fraction: 0.5,
            method_used: 'exact_cholesky',
            warnings: [],
            cuts: [],
          });
        }
        throw new Error(`unexpected ${s}`);
      },
    },
  });

  const out = await client.analytics(
    'graph_hodge_cut',
    {
      mode: 'subgraph',
      nodeRefs: [
        { dataset: 'bills', key: ['1'] },
        { dataset: 'bills', key: ['2'] },
      ],
      maxHops: 1,
      method: 'auto',
      top_k: 5,
    },
    { snapshot },
  );
  assert.equal(out.method_used, 'exact_cholesky');
  assert.equal(seenHodgeBody?.mode, 'directed');
  assert.equal(seenHodgeBody?.nodes, 2);
  assert.deepEqual(seenHodgeBody?.edges, [{ src: 0, dst: 1, weight_q16: 512, is_conflict: true }]);

  // Withheld nodeRef fails closed 403.
  await assert.rejects(
    () =>
      client.analytics(
        'graph_hodge_cut',
        {
          mode: 'subgraph',
          nodeRefs: [
            { dataset: 'bills', key: ['1'] },
            { dataset: 'secret', key: ['2'] },
          ],
          method: 'auto',
          top_k: 5,
        },
        { snapshot },
      ),
    (err: { status?: number; code?: string }) =>
      err?.status === 403 && err?.code === 'disclosure_refused',
  );

  // MCP catalog_graph_rpq dispatches cleanly through deps.graphQuery.analytics.
  const deps: McpDeps = {
    store: {
      list: async () => ({ catalogs: [] }) as never,
      snapshot: async () => snapshot,
    },
    access: {
      read: async () => {
        throw new Error('unused');
      },
      query: async () => {
        throw new Error('unused');
      },
      sql: async () => {
        throw new Error('unused');
      },
    },
    graphQuery: {
      isConfigured: () => true,
      analytics: async (cap) => ({
        catalog: 'urn:civic',
        catalogSha256: SHA_A,
        cap,
        ...SAMPLE_RPQ_RES,
      }),
      neighbors: async () => ({ neighbors: [] }),
      paths: async () => ({ paths: [] }),
    },
  };
  const mcpRpq = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'catalog_graph_rpq',
        arguments: { catalogId: 'civic', startNode: 1, targetNode: 2, chainPredicates: [4] },
      },
    },
    deps,
  )) as { result: { structuredContent: Record<string, unknown> } };
  assert.equal(mcpRpq.result.structuredContent.status, 'matched');

  // Verify api/graph.ts rejects > 64 KiB graph_audit request body (only hodge-cut gets 512 KiB).
  const bigAuditRes = await apiGraphPost({
    request: jsonPost('https://site.example/api/graph', {
      catalogId: 'civic',
      action: 'audit',
      padding: 'x'.repeat(70_000),
    }),
    locals: {},
  } as never);
  assert.equal(bigAuditRes.status, 413);
});

test('cold-review fixes P0-4, P1-6, P1-7: visibility filtering on all 4 graph routes, rendered stripping, visibility-before-cap, truncated cache bypass, and MAX_SUBGRAPH_EXPANSIONS', async () => {
  // P0-4 in publicGraphResult: non-zero visibility_rank rejected/stripped cleanly on all 4 routes.
  assert.equal(
    publicGraphResult('graph_rpq', { ...SAMPLE_RPQ_RES, visibility_rank: 1 }),
    undefined,
  );
  const rpqWithBadWitness = publicGraphResult('graph_rpq', {
    ...SAMPLE_RPQ_RES,
    witness: { ...SAMPLE_RPQ_RES.witness, visibility_rank: 1 },
  })!;
  assert.equal(rpqWithBadWitness.witness, null);
  assert.equal(rpqWithBadWitness.status, 'unmatched');
  assert.equal(rpqWithBadWitness.highestTier, null);
  assert.equal(rpqWithBadWitness.degraded, true);

  const macroFiltered = publicGraphResult('graph_macro', {
    ...SAMPLE_MACRO_RES,
    supernodes: [
      { ...SAMPLE_MACRO_RES.supernodes[0], visibility_rank: 0 },
      { ...SAMPLE_MACRO_RES.supernodes[0], comm_id: 2, visibility_rank: 1 },
    ],
    super_edges: [{ ...SAMPLE_MACRO_RES.super_edges[0], visibility_rank: 1 }],
    global_predicate_pills: [{ predicate: 4, count: 80, visibility_rank: 1 }],
    global_churn_pills: [{ sample_nodes: [1, 2], visibility_rank: 1 }],
    stpgc: { beta1: 0, visibility_rank: 1 },
  })!;
  assert.equal((macroFiltered.supernodes as unknown[]).length, 1);
  assert.equal((macroFiltered.super_edges as unknown[]).length, 0);
  assert.equal((macroFiltered.global_predicate_pills as unknown[]).length, 0);
  assert.equal((macroFiltered.global_churn_pills as unknown[]).length, 0);
  assert.deepEqual(macroFiltered.stpgc, {});
  assert.equal(macroFiltered.degraded, true);

  const auditFiltered = publicGraphResult('graph_audit', {
    ...SAMPLE_AUDIT_RES,
    summary: { secret: true, visibility_rank: 1 },
  })!;
  assert.equal(auditFiltered.summary, undefined);
  assert.equal(auditFiltered.degraded, true);

  const wpFiltered = publicGraphResult('graph_witness_pack', {
    ...SAMPLE_WITNESS_RES,
    items: [
      { nodeId: 1, label: 'Public Bill', visibility_rank: 0 },
      { nodeId: 2, label: 'Withheld Bill', visibility_rank: 1 },
    ],
    rendered: '# Witness Pack\n- Withheld Bill',
  })!;
  assert.equal((wpFiltered.items as unknown[]).length, 1);
  assert.equal(wpFiltered.rendered, undefined);
  assert.equal(wpFiltered.degraded, true);

  // P0-4 + P1-7 on serve.ts: visibility runs BEFORE 64 KiB cap; withheld witness_pack item strips rendered; truncated disables cache.
  const guardedManifest = {
    ...makeGraphManifest(['graph_rpq', 'graph_macro', 'graph_audit', 'graph_witness_pack']),
    planes: {
      graph: {
        index: SHA_B,
        nodes: 10,
        edges: 20,
        nodeTables: [
          {
            dataset: 'bills',
            datasetId: 'urn:bills',
            key: ['id'],
            edgeColumns: [],
            suggestFilters: { visibility_rank: ['0'] },
          },
        ],
        edgeTypes: [{ id: 'cites', link: {} }],
      },
    },
  };
  const guardedBucket: Bucket = {
    async get(key) {
      if (key.endsWith('/current.json')) return { json: async () => guardedManifest };
      return null;
    },
  };
  const guardedWorker = searchGraphWorker({
    capabilities: ['graph_rpq', 'graph_macro', 'graph_audit', 'graph_witness_pack'],
    graphRpq: async () => ({
      ...SAMPLE_RPQ_RES,
      witness: { ...SAMPLE_RPQ_RES.witness }, // missing visibility_rank on guarded graph!
    }),
    graphMacro: async () => ({
      ...SAMPLE_MACRO_RES,
      supernodes: [{ ...SAMPLE_MACRO_RES.supernodes[0], visibility_rank: 1 }],
      super_edges: [{ ...SAMPLE_MACRO_RES.super_edges[0] }],
      global_predicate_pills: [{ predicate: 4, count: 80 }],
      global_churn_pills: [{ sample_nodes: [1, 2] }],
      stpgc: { beta1: 1 },
    }),
    graphAudit: async () => ({
      ...SAMPLE_AUDIT_RES,
      summary: { secret: 'nope', visibility_rank: 1 },
    }),
    graphWitnessPack: async () => ({
      ...SAMPLE_WITNESS_RES,
      items: [
        { nodeId: 1, label: 'Keep Public', visibility_rank: 0 },
        { nodeId: 2, label: 'Drop Secret', blob: 'x'.repeat(80_000), visibility_rank: 1 },
      ],
      rendered: '# Contains Drop Secret',
    }),
  });

  const rpqRes = await (
    await guardedWorker.fetch(
      jsonPost('https://rows.example/civic/graph/rpq', {
        startNode: 1,
        targetNode: 2,
        chainPredicates: [4],
      }),
      { ROW_SEARCH_BUCKET: guardedBucket },
      {},
    )
  ).json();
  assert.equal(rpqRes.witness, null);
  assert.equal(rpqRes.status, 'unmatched');
  assert.equal(rpqRes.highestTier, null);
  assert.equal(rpqRes.degraded, true);

  const macroRes = await (
    await guardedWorker.fetch(
      jsonPost('https://rows.example/civic/graph/macro', { mode: 'scan' }),
      { ROW_SEARCH_BUCKET: guardedBucket },
      {},
    )
  ).json();
  assert.deepEqual(macroRes.supernodes, []);
  assert.deepEqual(macroRes.super_edges, []);
  assert.deepEqual(macroRes.stpgc, {});
  assert.equal(macroRes.super_edges_total, 0);
  assert.equal(macroRes.degraded, true);
  // Worker-filtered degraded graph_macro passes publicGraphResult without 503 (even when super_edges_total is omitted)
  const macroParsed = publicGraphResult('graph_macro', macroRes)!;
  assert.equal(macroParsed.super_edges_total, 0);
  assert.equal(macroParsed.degraded, true);
  assert.equal(isCacheablePayload(macroParsed), false);
  const { super_edges_total: _omittedTotal, ...macroNoTotal } = macroRes;
  const macroOmittedParsed = publicGraphResult('graph_macro', macroNoTotal)!;
  assert.equal(macroOmittedParsed.super_edges_total, 0);
  assert.equal(macroOmittedParsed.degraded, true);
  assert.equal(isCacheablePayload(macroOmittedParsed), false);
  // All 4 public*Result sanitizers preserve upstream degraded: true so edge-cache refuses to cache.
  for (const [cap, payload] of [
    ['graph_rpq', { ...SAMPLE_RPQ_RES, degraded: true }],
    ['graph_macro', { ...SAMPLE_MACRO_RES, degraded: true }],
    ['graph_audit', { ...SAMPLE_AUDIT_RES, degraded: true }],
    ['graph_witness_pack', { ...SAMPLE_WITNESS_RES, degraded: true }],
  ] as const) {
    const out = publicGraphResult(cap, payload)!;
    assert.equal(out.degraded, true, `expected degraded: true preserved for ${cap}`);
    assert.equal(isCacheablePayload(out), false, `expected uncacheable for degraded ${cap}`);
  }

  const auditRes = await (
    await guardedWorker.fetch(
      jsonPost('https://rows.example/civic/graph/audit', { audience: 'citizen' }),
      { ROW_SEARCH_BUCKET: guardedBucket },
      {},
    )
  ).json();
  assert.equal(auditRes.summary, undefined);
  assert.equal(auditRes.degraded, true);

  const wpRes = await (
    await guardedWorker.fetch(
      jsonPost('https://rows.example/civic/graph/witness-pack', {
        targets: [1],
        format: 'markdown',
      }),
      { ROW_SEARCH_BUCKET: guardedBucket },
      {},
    )
  ).json();
  assert.equal(wpRes.items.length, 1);
  assert.equal(wpRes.items[0].label, 'Keep Public');
  assert.equal(wpRes.rendered, undefined);
  assert.equal(
    wpRes.truncated,
    undefined,
    'dropping 80 KiB withheld item before cap keeps public item untruncated',
  );
  assert.equal(wpRes.degraded, true);

  // P1-6: buildHodgeSubgraphBody halts cleanly at MAX_SUBGRAPH_EXPANSIONS = 32 on maxHops=2 fanout.
  const snapshot = makeGraphSnapshot();
  let neighborCalls = 0;
  let nextId = 100;
  const fanoutClient = new GraphQueryClient({
    service: {
      fetch: async (url) => {
        const s = String(url);
        if (s.includes('/capabilities')) {
          return Response.json({
            ...makeGraphManifest(['graph_hodge_cut', 'graph_neighbors']),
            tables: {
              graph: {
                nodeTables: [
                  { dataset: 'bills', datasetId: 'urn:bills', key: ['id'], edgeColumns: [] },
                ],
                edgeTypes: [{ id: 'cites', link: {} }],
              },
            },
          });
        }
        if (s.endsWith('/graph/neighbors')) {
          neighborCalls += 1;
          return Response.json({
            catalog: 'urn:civic',
            neighbors: Array.from({ length: 10 }, () => ({
              edgeId: 'cites',
              direction: 'out',
              target: { dataset: 'bills', key: [String(nextId++)], external: false },
              weight: 1,
            })),
            more: false,
            unread: false,
          });
        }
        return Response.json({
          catalog: 'urn:civic',
          total_energy: 0,
          cyclic_energy: 0,
          frustration_energy: 0,
          cyclic_fraction: 0,
          method_used: 'empty',
          warnings: [],
          cuts: [],
        });
      },
    },
  });
  await fanoutClient.analytics(
    'graph_hodge_cut',
    {
      mode: 'subgraph',
      nodeRefs: Array.from({ length: 10 }, (_, i) => ({ dataset: 'bills', key: [String(i)] })),
      maxHops: 2,
      method: 'auto',
      top_k: 3,
    },
    { snapshot },
  );
  assert.equal(neighborCalls, 32);

  // P1-7: serve.ts CachedQuery path sends cache-control: no-store when result.truncated === true.
  const truncManifest = makeGraphManifest(['graph_rpq']);
  const truncBucket: Bucket = {
    async get(key) {
      if (key.endsWith('/current.json')) return { json: async () => truncManifest };
      return null;
    },
  };
  let seenCacheControl: string | null = null;
  const entry = searchGraphEntrypoints({
    capabilities: ['graph_rpq'],
    graphRpq: async () => ({ ...SAMPLE_RPQ_RES, truncated: true }),
  });
  const truncRes = await entry.fetch(
    jsonPost('https://rows.example/civic/graph/rpq', {
      startNode: 1,
      targetNode: 2,
      chainPredicates: [4],
    }),
    { ROW_SEARCH_BUCKET: truncBucket },
    {
      exports: {
        CachedQuery: ({ props }: { props: unknown }) => ({
          fetch: async (req: Request) => {
            const inner = await entry.cachedQueryFetch(
              req,
              { ROW_SEARCH_BUCKET: truncBucket },
              { props },
            );
            seenCacheControl = inner.headers.get('cache-control');
            return inner;
          },
        }),
      },
    },
  );
  assert.equal(truncRes.status, 200);
  assert.equal(seenCacheControl, 'no-store');
});
