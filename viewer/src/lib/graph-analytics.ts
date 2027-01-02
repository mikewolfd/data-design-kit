import { fsgxPolicySchema, isFsgxPolicy, observedSchema } from './graph-policy';
import { validateJsonSchema, type JsonSchemaObject } from './json-schema';
import {
  COMPACT_GRAPH_RESPONSE_BYTES,
  exactNumberToJs,
  extractCoverageCandorResponseFields,
  hasRefusedVisibilityRankFilter,
  isNonPublicAudience,
  type DisplayProvenance,
} from './search-params';

export { COMPACT_GRAPH_RESPONSE_BYTES };

/** Legacy `ddk_engine_core.mjs` method aliases mapped from canonical `graphAnalytics[].method` names. */
export const GRAPH_METHOD_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  graphFourCycle: 'fourCycle',
  graphScoutSplits: 'splits',
  graphMacro: 'macro',
  graphAudit: 'audit',
  graphWitnessPack: 'witnessPack',
  graphHodgeCut: 'graphHodgeCut',
  graphSheafAudit: 'sheafAudit',
  graphRpq: 'graphRpq',
});

/** Resolves a graph method on a Worker engine object, falling back to its `ddk_engine_core.mjs` alias. */
export function resolveGraphEngineMethod<T extends object, F = unknown>(
  engine: T,
  method: string,
): F | undefined {
  const rec = engine as Record<string, unknown>;
  if (typeof rec[method] === 'function') return rec[method] as F;
  const alias = GRAPH_METHOD_ALIASES[method];
  if (alias && typeof rec[alias] === 'function') return rec[alias] as F;
  return undefined;
}

const node = { type: 'integer', minimum: 0, maximum: 0xffffffff } as const;
const nodes = (maxItems: number) => ({
  type: 'array',
  items: node,
  minItems: 1,
  maxItems,
  uniqueItems: true,
});
const predicate = { type: ['integer', 'null'], minimum: 0, maximum: 4095 };
const limit = { type: 'integer', minimum: 1, maximum: 100 };
const traversal = {
  distinctVars: { type: 'boolean' },
  maxExpandedMids: { ...limit, maximum: 12 },
  maxHubDegree: { ...node, minimum: 1 },
  year: { ...node, maximum: 9999 },
  observed: observedSchema,
};
const splitOptions = { topK: limit, minSharedNeighbors: node };
function schema(required: string[], properties: NonNullable<JsonSchemaObject['properties']>) {
  return { type: 'object' as const, additionalProperties: false, required, properties };
}

const HODGE_MAX_NODES = 4096;
const HODGE_MAX_EDGES = 32768;
export const HODGE_CUT_REQUEST_BYTES = 512 * 1024;
export const SHEAF_AUDIT_REQUEST_BYTES = 512 * 1024;
const SHEAF_MIN_DIM = 1;
const SHEAF_MAX_DIM = 64;
const SHEAF_MAX_NODES = 16_384;
const SHEAF_MAX_EDGES = 65_536;
const SHEAF_LOOP_KEYS = new Set([
  'num_nodes',
  'dim',
  'tol',
  'edges',
  'audienceScope',
  'audience_scope',
]);
const SHEAF_CYCLE_KEYS = new Set([
  'dim',
  'tol',
  'probe',
  'transports',
  'audienceScope',
  'audience_scope',
]);
const SHEAF_EDGE_KEYS = new Set(['u', 'v', 'transport']);
const SHEAF_TRANSPORT_KEYS = new Set(['kind', 'v', 'scale']);
const HODGE_MAX_WARNINGS = 64;
const HODGE_MAX_WARNING_CHARS = 512;
const HODGE_METHODS = new Set(['empty', 'exact_cholesky', 'jl_pcg', 'hybrid']);
const HODGE_RAW_EDGE_KEYS = ['u', 'v', 'flow', 'weight'] as const;
const HODGE_DIRECTED_EDGE_KEYS = ['src', 'dst', 'weight_q16', 'is_conflict'] as const;
const RPQ_TIERS = ['asserted', 'derived', 'hypothesis'] as const;
const RPQ_TIER_SET = new Set<string>(RPQ_TIERS);
const MACRO_SORT_BY = [
  'bridge',
  'conflict',
  'curl',
  'curl_per_edge',
  'density',
  'k_core',
  'size',
  'surprise',
  'temporal_burst',
] as const;
const MACRO_SORT_SET = new Set<string>(MACRO_SORT_BY);
const MACRO_ATLAS_SOURCES = new Set(['fsma_macro_atlas', 'fsga_macro_atlas']);
const DISPLAY_PROVENANCE_TIERS = new Set(['ASSERTED', 'DERIVED', 'HYPOTHESIS_SIGNAL']);
const WITNESS_EFFECTIVE_TIERS = new Set(['ASSERTED', 'DERIVED', 'HYPOTHESIS_SIGNAL', 'REVOKED']);
const U64_HEX_RE = /^0x[0-9a-fA-F]{1,16}$/;
const PRED_KEY_RE = /^(?:0|[1-9]\d{0,3})$/;
const SOFT_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const UTF8_ENCODER = new TextEncoder();

const keyPartSchema = {
  anyOf: [
    { type: 'string', minLength: 1 },
    {
      type: 'integer',
      minimum: Number.MIN_SAFE_INTEGER,
      maximum: Number.MAX_SAFE_INTEGER,
    },
  ],
} as const;

const graphNodeRefSchema = schema(['dataset', 'key'], {
  dataset: { type: 'string', pattern: '\\S' },
  key: {
    type: 'array',
    items: keyPartSchema,
    minItems: 1,
    maxItems: 16,
  },
});

const rpqPredIntSchema = { type: 'integer', minimum: 0, maximum: 4095 } as const;
const rpqStepObjectSchema = schema([], {
  predicate: rpqPredIntSchema,
  predicates: {
    type: 'array',
    items: rpqPredIntSchema,
    minItems: 1,
    maxItems: 16,
  },
  quantifier: { enum: ['one', 'opt', 'star', 'plus'] },
});

const witnessTargetObjectSchema = schema(['dataset', 'key'], {
  dataset: { type: 'string', pattern: '\\S' },
  key: {
    anyOf: [
      keyPartSchema,
      {
        type: 'array',
        items: keyPartSchema,
        minItems: 1,
        maxItems: 16,
      },
    ],
  },
});

const epochWindowSchema = schema(['start', 'end'], {
  start: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  end: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
});

const isUintBelow = (value: unknown, limit: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < limit;

function hasExactKeys(
  value: unknown,
  expected: readonly string[],
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === expected.length &&
    expected.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

function isValidHodgeEdge(edge: unknown, mode: 'raw' | 'directed', nodes: number): boolean {
  if (mode === 'raw') {
    return (
      hasExactKeys(edge, HODGE_RAW_EDGE_KEYS) &&
      isUintBelow(edge.u, nodes) &&
      isUintBelow(edge.v, nodes) &&
      typeof edge.flow === 'number' &&
      Number.isFinite(edge.flow) &&
      typeof edge.weight === 'number' &&
      Number.isFinite(edge.weight) &&
      edge.weight >= 0
    );
  }
  return (
    hasExactKeys(edge, HODGE_DIRECTED_EDGE_KEYS) &&
    isUintBelow(edge.src, nodes) &&
    isUintBelow(edge.dst, nodes) &&
    isUintBelow(edge.weight_q16, 65536) &&
    typeof edge.is_conflict === 'boolean'
  );
}

const hodgeRawEdgeSchema = schema([...HODGE_RAW_EDGE_KEYS], {
  u: { type: 'integer', minimum: 0, maximum: HODGE_MAX_NODES - 1 },
  v: { type: 'integer', minimum: 0, maximum: HODGE_MAX_NODES - 1 },
  flow: { type: 'number' },
  weight: { type: 'number', minimum: 0 },
});
const hodgeDirectedEdgeSchema = schema([...HODGE_DIRECTED_EDGE_KEYS], {
  src: { type: 'integer', minimum: 0, maximum: HODGE_MAX_NODES - 1 },
  dst: { type: 'integer', minimum: 0, maximum: HODGE_MAX_NODES - 1 },
  weight_q16: { type: 'integer', minimum: 0, maximum: 65535 },
  is_conflict: { type: 'boolean' },
});

const unwrapFloat = (value: unknown): unknown =>
  value && typeof value === 'object' && !Array.isArray(value) ? exactNumberToJs(value) : value;

function normalizeSheafTransportFloats(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  const hasV = Object.prototype.hasOwnProperty.call(rec, 'v') && Array.isArray(rec.v);
  const hasScale = Object.prototype.hasOwnProperty.call(rec, 'scale');
  if (!hasV && !hasScale) return raw;
  return {
    ...rec,
    ...(hasV ? { v: (rec.v as unknown[]).map(unwrapFloat) } : {}),
    ...(hasScale ? { scale: unwrapFloat(rec.scale) } : {}),
  };
}

function isValidFiniteVector(value: unknown, dim: number): boolean {
  return (
    Array.isArray(value) &&
    value.length === dim &&
    value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
  );
}

function isValidSheafTransport(value: unknown, dim: number): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (Object.keys(rec).some((k) => !SHEAF_TRANSPORT_KEYS.has(k))) return false;
  if (rec.kind === 'identity') {
    return (
      (rec.v === undefined || rec.v === null) && (rec.scale === undefined || rec.scale === null)
    );
  }
  if (rec.kind === 'householder') {
    if (!isValidFiniteVector(rec.v, dim)) return false;
    if (rec.scale !== undefined && rec.scale !== null) {
      if (typeof rec.scale !== 'number' || !Number.isFinite(rec.scale) || rec.scale === 0) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/** Unwrap exact-number `{ $number: "..." }` floats produced by `http.ts::body()` for raw Hodge and sheaf audit requests. */
export function normalizeAnalyticsFloatFields(
  tool: GraphAnalytics,
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (tool.capability === 'graph_sheaf_audit') {
    const out: Record<string, unknown> = { ...body };
    if (Object.prototype.hasOwnProperty.call(out, 'tol')) {
      out.tol = unwrapFloat(out.tol);
    }
    if (Array.isArray(out.probe)) {
      out.probe = out.probe.map(unwrapFloat);
    }
    if (Array.isArray(out.edges)) {
      out.edges = out.edges.map((edge) => {
        if (!edge || typeof edge !== 'object' || Array.isArray(edge)) return edge;
        const rec = edge as Record<string, unknown>;
        if (!Object.prototype.hasOwnProperty.call(rec, 'transport')) return edge;
        return { ...rec, transport: normalizeSheafTransportFloats(rec.transport) };
      });
    }
    if (Array.isArray(out.transports)) {
      out.transports = out.transports.map(normalizeSheafTransportFloats);
    }
    return out;
  }
  if (tool.capability !== 'graph_hodge_cut' || body.mode !== 'raw' || !Array.isArray(body.edges)) {
    return body;
  }
  return {
    ...body,
    edges: body.edges.map((edge) => {
      if (!edge || typeof edge !== 'object' || Array.isArray(edge)) return edge;
      const rec = edge as Record<string, unknown>;
      const hasFlow = Object.prototype.hasOwnProperty.call(rec, 'flow');
      const hasWeight = Object.prototype.hasOwnProperty.call(rec, 'weight');
      if (!hasFlow && !hasWeight) return edge;
      return {
        ...rec,
        ...(hasFlow ? { flow: exactNumberToJs(rec.flow) } : {}),
        ...(hasWeight ? { weight: exactNumberToJs(rec.weight) } : {}),
      };
    }),
  };
}

/** Numeric node and predicate IDs belong to one pinned graph. No free-form query text. */
export const graphAnalytics = [
  {
    capability: 'graph_sparql',
    method: 'graphSparql',
    path: 'sparql',
    description:
      'Evaluate a bounded two-hop SPARQL path by predicate ID. Supply three node positions with at least one known ID and null for each variable, or two triples with named variables and a map of anchors. inv1 and inv2 reverse the steps.',
    schema: schema(['anchors'], {
      ...traversal,
      p1: predicate,
      p2: predicate,
      inv1: { type: 'boolean' },
      inv2: { type: 'boolean' },
      triples: {
        type: 'array',
        minItems: 2,
        maxItems: 2,
        items: { type: 'array', minItems: 3, maxItems: 3 },
      },
      anchors: {
        anyOf: [
          {
            type: 'array',
            items: { ...node, type: ['integer', 'null'] },
            minItems: 3,
            maxItems: 3,
          },
          { type: 'object', minProperties: 1, maxProperties: 3, additionalProperties: node },
        ],
      },
      projection: {
        ...nodes(3),
        items: {
          anyOf: [
            { ...node, maximum: 2 },
            { type: 'string', pattern: '^\\?[a-zA-Z_][a-zA-Z_0-9]*$' },
          ],
        },
      },
      topK: limit,
      fsgxPolicy: fsgxPolicySchema,
    }),
  },
  {
    capability: 'graph_four_cycle',
    method: 'graphFourCycle',
    path: 'four-cycle',
    description:
      'Find or count four-edge cycles from known node IDs. Specify a predicate ID or null and a direction for each step.',
    schema: schema(['anchors', 'predicates', 'directions'], {
      ...traversal,
      anchors: nodes(12),
      predicates: { type: 'array', items: predicate, minItems: 4, maxItems: 4 },
      directions: {
        type: 'array',
        items: { enum: ['fwd', 'inv', 'undir'] },
        minItems: 4,
        maxItems: 4,
      },
      countOnly: { type: 'boolean' },
      limit,
    }),
  },
  {
    capability: 'graph_scout_splits',
    method: 'graphScoutSplits',
    path: 'splits',
    description:
      'Find candidate split identities by shared neighbors. Use topK and minSharedNeighbors for the published summary, or lens node IDs and options for a live check. Candidates need review.',
    schema: schema([], {
      ...splitOptions,
      lens: nodes(12),
      options: schema([], {
        ...splitOptions,
        year: traversal.year,
        observed: observedSchema,
        maxHubDegree: traversal.maxHubDegree,
        predicates: { type: 'array', minItems: 1, maxItems: 64, items: { ...node, maximum: 4095 } },
      }),
    }),
  },
  {
    capability: 'graph_scout_links',
    method: 'graphScoutLinks',
    path: 'radar/missing-links',
    description:
      'Rank possible missing links between two sets of node IDs, up to 16 distinct nodes in total. These are candidates for review.',
    schema: schema(['lensNodes'], {
      lensNodes: nodes(16),
      candidateNodes: nodes(16),
      k: limit,
      scoringMode: { enum: ['surprise', 'link'] },
      minSharedNeighbors: node,
      returnWitnesses: { type: 'boolean' },
    }),
  },
  {
    capability: 'graph_hodge_cut',
    method: 'graphHodgeCut',
    path: 'hodge-cut',
    description: `Pinpoint cyclic conflict edges via discrete Hodge decomposition over caller-supplied public edges (${HODGE_CUT_REQUEST_BYTES / 1024} KiB HTTP request body limit) or a bounded disclosed nodeRefs subgraph. Supply raw edges ({u, v, flow, weight}) when mode is "raw", directed edges ({src, dst, weight_q16, is_conflict}) when mode is "directed", or nodeRefs (2..32) when mode is "subgraph".`,
    schema: schema(['mode', 'method', 'top_k'], {
      mode: { enum: ['raw', 'directed', 'subgraph'] },
      nodes: { type: 'integer', minimum: 0, maximum: HODGE_MAX_NODES },
      edges: {
        type: 'array',
        maxItems: HODGE_MAX_EDGES,
        items: { oneOf: [hodgeRawEdgeSchema, hodgeDirectedEdgeSchema] },
      },
      nodeRefs: {
        type: 'array',
        minItems: 2,
        maxItems: 32,
        items: graphNodeRefSchema,
      },
      maxHops: { enum: [1, 2] },
      edgeIds: {
        type: 'array',
        items: { type: 'string', pattern: '\\S' },
        maxItems: 64,
      },
      method: { enum: ['auto', 'exact', 'jl'] },
      top_k: { type: 'integer', minimum: 0, maximum: 0xffffffff },
      audienceScope: { enum: ['public'] },
      audience_scope: { enum: ['public'] },
    }),
  },
  {
    capability: 'graph_sheaf_audit',
    method: 'graphSheafAudit',
    path: 'sheaf-audit',
    description: `Run an O(d) Householder sheaf H^1 contradiction audit over caller-supplied public edge transports (${SHEAF_AUDIT_REQUEST_BYTES / 1024} KiB HTTP request body limit). Supply {num_nodes, dim, edges, tol?} for loop contradiction detection or {dim, transports, probe?, tol?} for cycle holonomy energy.`,
    schema: schema(['dim'], {
      num_nodes: { type: 'integer', minimum: 0, maximum: SHEAF_MAX_NODES },
      dim: { type: 'integer', minimum: SHEAF_MIN_DIM, maximum: SHEAF_MAX_DIM },
      tol: { type: ['number', 'null'], minimum: 0 },
      edges: {
        type: 'array',
        maxItems: SHEAF_MAX_EDGES,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['u', 'v', 'transport'],
          properties: {
            u: { type: 'integer', minimum: 0, maximum: SHEAF_MAX_NODES - 1 },
            v: { type: 'integer', minimum: 0, maximum: SHEAF_MAX_NODES - 1 },
            transport: {
              type: 'object',
              additionalProperties: false,
              required: ['kind'],
              properties: {
                kind: { enum: ['identity', 'householder'] },
                v: { type: ['array', 'null'], items: { type: 'number' }, maxItems: SHEAF_MAX_DIM },
                scale: { type: ['number', 'null'] },
              },
            },
          },
        },
      },
      probe: { type: ['array', 'null'], items: { type: 'number' }, maxItems: SHEAF_MAX_DIM },
      transports: {
        type: 'array',
        maxItems: SHEAF_MAX_EDGES,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['kind'],
          properties: {
            kind: { enum: ['identity', 'householder'] },
            v: { type: ['array', 'null'], items: { type: 'number' }, maxItems: SHEAF_MAX_DIM },
            scale: { type: ['number', 'null'] },
          },
        },
      },
      audienceScope: { enum: ['public'] },
      audience_scope: { enum: ['public'] },
    }),
  },
  {
    capability: 'graph_rpq',
    method: 'graphRpq',
    path: 'rpq',
    description:
      'Evaluate a bounded <=8-state Regular Path Query (ThermometerRPQ) between two public node IDs with provenance-tier filtering (never revoked) and optional epoch windows.',
    schema: schema(['startNode', 'targetNode'], {
      startNode: node,
      targetNode: node,
      chainPredicates: {
        type: 'array',
        minItems: 1,
        maxItems: 7,
        items: { anyOf: [rpqPredIntSchema, rpqStepObjectSchema] },
      },
      numStates: { type: 'integer', minimum: 1, maximum: 8 },
      startMask: { type: 'integer', minimum: 1, maximum: 255 },
      acceptMask: { type: 'integer', minimum: 1, maximum: 255 },
      transitions: {
        type: 'object',
        minProperties: 1,
        maxProperties: 64,
        additionalProperties: { type: 'string', pattern: '^0x[0-9a-fA-F]{1,16}$' },
      },
      minTier: { enum: [...RPQ_TIERS] },
      epochWindow: epochWindowSchema,
      enforceEpochs: { type: 'boolean' },
      currentOnly: { type: 'boolean' },
      asOfYear: traversal.year,
      minHops: { type: 'integer', minimum: 0, maximum: 16 },
      maxHops: { type: 'integer', minimum: 0, maximum: 16 },
      revokedNodes: { type: 'array', maxItems: 256, items: node },
      includeQuarantined: { type: 'boolean' },
      maxWaves: { type: 'integer', minimum: 1, maximum: 64 },
      audienceScope: { enum: ['public'] },
      audience_scope: { enum: ['public'] },
    }),
  },
  {
    capability: 'graph_macro',
    method: 'graphMacro',
    path: 'macro',
    description:
      'Scan macro community supernodes, STPGC cycles, and anomaly pills from the FSMA0001 atlas. Outputs are hypothesis signals and require verification before citing as fact.',
    schema: schema([], {
      mode: { enum: ['scan', 'hotspots'] },
      sort_by: { enum: [...MACRO_SORT_BY] },
      top_k: { type: 'integer', minimum: 1, maximum: 256 },
      include_global_pills: { type: 'boolean' },
      audienceScope: { enum: ['public'] },
      audience_scope: { enum: ['public'] },
    }),
  },
  {
    capability: 'graph_audit',
    method: 'graphAudit',
    path: 'audit',
    description:
      'Return a compact (<= 64 KiB) graph integrity audit reporting sheaf conflict cycles, bitemporal gluing obstructions, and provenance summary.',
    schema: schema([], {
      audience: { enum: ['default', 'citizen'] },
      audienceScope: { enum: ['public'] },
      audience_scope: { enum: ['public'] },
    }),
  },
  {
    capability: 'graph_witness_pack',
    method: 'graphWitnessPack',
    path: 'witness-pack',
    description:
      'Assemble a compact (<= 64 KiB) citation-ready witness pack for 1..32 public graph nodes with provenance semiring and withholding gate metadata.',
    schema: schema(['targets'], {
      targets: {
        type: 'array',
        minItems: 1,
        maxItems: 32,
        items: { anyOf: [node, witnessTargetObjectSchema] },
      },
      budgetTokens: { type: 'integer', minimum: 1, maximum: 4096 },
      maxHops: { type: 'integer', minimum: 1, maximum: 2 },
      maxEdges: { type: 'integer', minimum: 1, maximum: 1024 },
      maxHubDegree: { type: 'integer', minimum: 1, maximum: 4096 },
      format: { enum: ['json', 'markdown', 'csv'] },
      audience: { enum: ['default', 'citizen'] },
      observed: observedSchema,
      audienceScope: { enum: ['public'] },
      audience_scope: { enum: ['public'] },
    }),
  },
] as const;
export type GraphAnalytics = (typeof graphAnalytics)[number];
export type GraphCapability = GraphAnalytics['capability'];

/** Translate a two-triple basic graph pattern to the three slots read by the block engine. */
export function analyticsBody(
  tool: GraphAnalytics,
  body: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (tool.capability === 'graph_four_cycle' && !body.countOnly && body.limit === undefined)
    return { ...body, limit: 100 };
  if (tool.capability !== 'graph_sparql') return body;
  const { triples, anchors, projection, ...rest } = body;
  if (triples === undefined) {
    if (
      !Array.isArray(anchors) ||
      !anchors.some((n) => n !== null) ||
      (Array.isArray(projection) && !projection.every(Number.isInteger))
    )
      return;
    return body;
  }
  if (
    !Array.isArray(triples) ||
    !anchors ||
    Array.isArray(anchors) ||
    typeof anchors !== 'object' ||
    ['p1', 'p2', 'inv1', 'inv2'].some((k) => Object.hasOwn(rest, k))
  )
    return;
  for (const term of triples) {
    if (
      !Array.isArray(term) ||
      term.length !== 3 ||
      ![term[0], term[2]].every(
        (v) => typeof v === 'string' && /^\?[a-zA-Z_][a-zA-Z_0-9]*$/.test(v),
      ) ||
      !validateJsonSchema(predicate, term[1])
    )
      return;
  }
  const [[a, p1, b], [c, p2, d]] = triples;
  const middle = [a, b].find((v) => v === c || v === d);
  if (!middle || new Set([a, b, c, d]).size !== 3) return;
  const slots = [a === middle ? b : a, middle, c === middle ? d : c];
  if (Object.keys(anchors).some((k) => !slots.includes(k))) return;
  const positions = Array.isArray(projection) ? projection.map((v) => slots.indexOf(v)) : [0, 1, 2];
  if (positions.includes(-1)) return;
  const values = anchors as Record<string, number>;
  return {
    ...rest,
    p1,
    p2,
    inv1: a === middle,
    inv2: d === middle,
    anchors: slots.map((v) => values[v] ?? null),
    projection: positions,
  };
}

export function validAnalytics(tool: GraphAnalytics, body: Record<string, unknown>): boolean {
  if (!validateJsonSchema(tool.schema, body)) return false;
  switch (tool.capability) {
    case 'graph_sparql':
      return (
        analyticsBody(tool, body) !== undefined &&
        (body.fsgxPolicy === undefined || isFsgxPolicy(body.fsgxPolicy))
      );
    case 'graph_scout_links':
      return (
        new Set([...(body.lensNodes as number[]), ...((body.candidateNodes ?? []) as number[])])
          .size <= 16
      );
    case 'graph_scout_splits':
      return body.lens === undefined
        ? body.options === undefined
        : body.topK === undefined && body.minSharedNeighbors === undefined;
    case 'graph_four_cycle':
      return true;
    case 'graph_hodge_cut': {
      const mode = body.mode;
      if (mode === 'subgraph') {
        if (body.nodes !== undefined || body.edges !== undefined) return false;
        return (
          Array.isArray(body.nodeRefs) && body.nodeRefs.length >= 2 && body.nodeRefs.length <= 32
        );
      }
      if (body.nodeRefs !== undefined || body.maxHops !== undefined || body.edgeIds !== undefined) {
        return false;
      }
      const nodeCount = body.nodes;
      const edges = body.edges;
      if (
        (mode !== 'raw' && mode !== 'directed') ||
        !isUintBelow(nodeCount, HODGE_MAX_NODES + 1) ||
        !Array.isArray(edges) ||
        edges.length > HODGE_MAX_EDGES
      )
        return false;
      return edges.every((edge) => isValidHodgeEdge(edge, mode, nodeCount));
    }
    case 'graph_sheaf_audit': {
      const dim = body.dim;
      if (
        typeof dim !== 'number' ||
        !Number.isSafeInteger(dim) ||
        dim < SHEAF_MIN_DIM ||
        dim > SHEAF_MAX_DIM
      ) {
        return false;
      }
      if (body.tol !== undefined && body.tol !== null) {
        if (typeof body.tol !== 'number' || !Number.isFinite(body.tol) || body.tol < 0) {
          return false;
        }
      }
      const hasEdges = Object.prototype.hasOwnProperty.call(body, 'edges');
      const hasTransports = Object.prototype.hasOwnProperty.call(body, 'transports');
      if (!hasEdges && hasTransports) {
        if (Object.keys(body).some((k) => !SHEAF_CYCLE_KEYS.has(k))) return false;
        if (body.probe !== undefined && body.probe !== null && !isValidFiniteVector(body.probe, dim)) {
          return false;
        }
        return (
          Array.isArray(body.transports) &&
          body.transports.length <= SHEAF_MAX_EDGES &&
          body.transports.every((t) => isValidSheafTransport(t, dim))
        );
      }
      if (Object.keys(body).some((k) => !SHEAF_LOOP_KEYS.has(k))) return false;
      const numNodes = body.num_nodes;
      if (
        typeof numNodes !== 'number' ||
        !Number.isSafeInteger(numNodes) ||
        numNodes < 0 ||
        numNodes > SHEAF_MAX_NODES ||
        !Array.isArray(body.edges) ||
        body.edges.length > SHEAF_MAX_EDGES
      ) {
        return false;
      }
      return body.edges.every((edge) => {
        if (!edge || typeof edge !== 'object' || Array.isArray(edge)) return false;
        const rec = edge as Record<string, unknown>;
        if (Object.keys(rec).some((k) => !SHEAF_EDGE_KEYS.has(k))) return false;
        return (
          isUintBelow(rec.u, numNodes) &&
          isUintBelow(rec.v, numNodes) &&
          isValidSheafTransport(rec.transport, dim)
        );
      });
    }
    case 'graph_rpq': {
      if (body.minTier !== undefined && !RPQ_TIER_SET.has(String(body.minTier))) return false;
      const hasChain = body.chainPredicates !== undefined;
      const nfaFields = [body.numStates, body.startMask, body.acceptMask, body.transitions];
      const hasAnyNfa = nfaFields.some((v) => v !== undefined);
      const hasAllNfa = nfaFields.every((v) => v !== undefined);
      if (hasChain === hasAnyNfa) return false;
      if (hasChain) {
        const steps = body.chainPredicates as unknown[];
        for (const step of steps) {
          if (typeof step === 'number') continue;
          if (!step || typeof step !== 'object' || Array.isArray(step)) return false;
          const rec = step as Record<string, unknown>;
          const hasSingle = rec.predicate !== undefined;
          const hasMulti = rec.predicates !== undefined;
          if (hasSingle === hasMulti) return false;
        }
      } else {
        if (!hasAllNfa) return false;
        const maxMask = (1 << (body.numStates as number)) - 1;
        if ((body.startMask as number) > maxMask || (body.acceptMask as number) > maxMask) {
          return false;
        }
        const transitions = body.transitions as Record<string, string>;
        for (const [predKey, maskHex] of Object.entries(transitions)) {
          if (!PRED_KEY_RE.test(predKey) || Number(predKey) > 4095 || !U64_HEX_RE.test(maskHex)) {
            return false;
          }
        }
      }
      if (body.epochWindow !== undefined) {
        const ew = body.epochWindow as { start: number; end: number };
        if (ew.start >= ew.end) return false;
      }
      if (
        body.minHops !== undefined &&
        body.maxHops !== undefined &&
        (body.minHops as number) > (body.maxHops as number)
      ) {
        return false;
      }
      return true;
    }
    case 'graph_macro':
    case 'graph_audit':
    case 'graph_witness_pack':
      return true;
  }
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function jsonByteLength(value: unknown): number {
  return UTF8_ENCODER.encode(JSON.stringify(value)).byteLength;
}

function sanitizeDisplayProvenance(raw: unknown): DisplayProvenance | undefined {
  if (!isPlainObj(raw) || isNonPublicAudience(raw)) return undefined;
  if (typeof raw.tier !== 'string' || !DISPLAY_PROVENANCE_TIERS.has(raw.tier)) return undefined;
  if (
    typeof raw.badgeLabel !== 'string' ||
    SOFT_CTRL_RE.test(raw.badgeLabel) ||
    typeof raw.label !== 'string' ||
    SOFT_CTRL_RE.test(raw.label) ||
    typeof raw.showInDefaultCitizenUi !== 'boolean' ||
    typeof raw.publishableAsFact !== 'boolean' ||
    typeof raw.caveat !== 'string' ||
    SOFT_CTRL_RE.test(raw.caveat) ||
    !Number.isSafeInteger(raw.hypothesisBleedCount) ||
    (raw.hypothesisBleedCount as number) < 0
  ) {
    return undefined;
  }
  const out: DisplayProvenance = {
    tier: raw.tier as DisplayProvenance['tier'],
    badgeLabel: raw.badgeLabel.slice(0, 128),
    label: raw.label.slice(0, 256),
    showInDefaultCitizenUi: raw.showInDefaultCitizenUi,
    publishableAsFact: raw.publishableAsFact,
    caveat: raw.caveat.slice(0, 512),
    hypothesisBleedCount: raw.hypothesisBleedCount as number,
  };
  if (typeof raw.calibratedFdr === 'boolean') out.calibratedFdr = raw.calibratedFdr;
  if (typeof raw.scoringMode === 'string' && !SOFT_CTRL_RE.test(raw.scoringMode)) {
    out.scoringMode = raw.scoringMode.slice(0, 64);
  }
  return out;
}

const isSafeNonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function sanitizeFiniteNumberFields(
  raw: Record<string, unknown>,
  keys: readonly string[],
): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  for (const key of keys) {
    const val = raw[key];
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
    out[key] = val;
  }
  return out;
}

function withCandor(
  output: Record<string, unknown>,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const candor = extractCoverageCandorResponseFields(raw);
  return Object.keys(candor).length > 0 ? { ...output, ...candor } : output;
}

function fitCompactRecord(
  record: Record<string, unknown>,
  onTruncate: (next: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  if (jsonByteLength(record) <= COMPACT_GRAPH_RESPONSE_BYTES) return record;
  const copy = { ...record };
  for (let i = 0; i < 64; i += 1) {
    if (!onTruncate(copy)) break;
    copy.truncated = true;
    copy.truncated_reason = 'response_budget';
    if (jsonByteLength(copy) <= COMPACT_GRAPH_RESPONSE_BYTES) return copy;
  }
  return jsonByteLength(copy) <= COMPACT_GRAPH_RESPONSE_BYTES ? copy : undefined;
}

function publicRpqResult(result: Record<string, unknown>): Record<string, unknown> | undefined {
  const { witness: rawWitness, ...rpqEnvelope } = result;
  if (hasRefusedVisibilityRankFilter(rpqEnvelope)) return;
  let status = result.status;
  if (status !== 'matched' && status !== 'unmatched' && status !== 'truncated') return;
  let highestTier = result.highestTier;
  if (highestTier !== null && (typeof highestTier !== 'string' || !RPQ_TIER_SET.has(highestTier))) {
    return;
  }
  let witness: Record<string, unknown> | null = null;
  let witnessDropped = false;
  if (rawWitness !== null && rawWitness !== undefined) {
    if (!isPlainObj(rawWitness)) return;
    if (hasRefusedVisibilityRankFilter(rawWitness)) {
      witness = null;
      status = 'unmatched';
      highestTier = null;
      witnessDropped = true;
    } else {
      const w = rawWitness;
      if (
        !Array.isArray(w.nodeIds) ||
        !w.nodeIds.every((n) => isSafeNonNegInt(n) && n <= 0xffffffff) ||
        !Array.isArray(w.edgePreds) ||
        !w.edgePreds.every((p) => isSafeNonNegInt(p) && p <= 4095) ||
        !Array.isArray(w.edgeTiers) ||
        !w.edgeTiers.every((t) => typeof t === 'string' && RPQ_TIER_SET.has(t)) ||
        typeof w.witnessTier !== 'string' ||
        !RPQ_TIER_SET.has(w.witnessTier) ||
        !isSafeNonNegInt(w.hopCount) ||
        typeof w.truncated !== 'boolean'
      ) {
        return;
      }
      let epochIntersection: { start: number; end: number } | null = null;
      if (w.epochIntersection !== null && w.epochIntersection !== undefined) {
        if (
          !isPlainObj(w.epochIntersection) ||
          !isSafeNonNegInt(w.epochIntersection.start) ||
          !isSafeNonNegInt(w.epochIntersection.end)
        ) {
          return;
        }
        epochIntersection = { start: w.epochIntersection.start, end: w.epochIntersection.end };
      }
      witness = {
        nodeIds: w.nodeIds,
        edgePreds: w.edgePreds,
        edgeTiers: w.edgeTiers,
        witnessTier: w.witnessTier,
        hopCount: w.hopCount,
        epochIntersection,
        truncated: w.truncated,
      };
    }
  }
  if (typeof result.truncated !== 'boolean') return;
  const counts = sanitizeFiniteNumberFields(result, [
    'visitedStates',
    'assertedEvictions',
    'droppedLowTier',
    'revokedMasked',
    'edgesScanned',
    'wavesExpanded',
    'dirGets',
    'adjGets',
  ]);
  if (!counts) return;
  return withCandor(
    {
      status,
      highestTier,
      witness,
      truncated: result.truncated,
      ...(witnessDropped || result.degraded === true ? { degraded: true } : {}),
      ...counts,
    },
    result,
  );
}

const MACRO_NODE_NUM_FIELDS = [
  'comm_id',
  'node_count',
  'internal_edges',
  'cut_edges',
  'ext_super_neighbors',
  'max_k_core',
  'mean_k_core',
  'conflict_edges',
  'conflict_density',
  'curl_energy',
  'curl_energy_per_edge',
  'curl_all_frac',
  'bridge_entropy',
  'temporal_burst',
  'surprise_score',
  'density',
  'flags',
] as const;

function publicMacroResult(result: Record<string, unknown>): Record<string, unknown> | undefined {
  if (
    result.provenance_tier !== 'HYPOTHESIS_SIGNAL' ||
    typeof result.atlas_source !== 'string' ||
    !MACRO_ATLAS_SOURCES.has(result.atlas_source) ||
    typeof result.atlas_live_compatible !== 'boolean' ||
    typeof result.stpgc_beta1_invariant !== 'boolean' ||
    !isSafeNonNegInt(result.nodes) ||
    !isSafeNonNegInt(result.edges) ||
    !isSafeNonNegInt(result.num_supernodes) ||
    !isSafeNonNegInt(result.num_super_edges) ||
    typeof result.sort_by !== 'string' ||
    !MACRO_SORT_SET.has(result.sort_by) ||
    !isSafeNonNegInt(result.top_k) ||
    !isPlainObj(result.stpgc) ||
    !Array.isArray(result.supernodes) ||
    result.supernodes.length > 256 ||
    !Array.isArray(result.super_edges) ||
    result.super_edges.length > 200 ||
    !(
      isSafeNonNegInt(result.super_edges_total) ||
      (result.degraded === true && result.super_edges_total === undefined)
    ) ||
    !Array.isArray(result.global_predicate_pills) ||
    !Array.isArray(result.global_churn_pills)
  ) {
    return;
  }
  const {
    supernodes: rawSupernodes,
    super_edges: rawSuperEdges,
    global_predicate_pills: rawPredPills,
    global_churn_pills: rawChurnPills,
    stpgc: rawStpgc,
    ...macroEnvelope
  } = result;
  if (hasRefusedVisibilityRankFilter(macroEnvelope)) return;
  let droppedAny = false;
  const supernodes: Record<string, unknown>[] = [];
  for (const raw of rawSupernodes as unknown[]) {
    if (!isPlainObj(raw)) return;
    if (hasRefusedVisibilityRankFilter(raw)) {
      droppedAny = true;
      continue;
    }
    const nums = sanitizeFiniteNumberFields(raw, MACRO_NODE_NUM_FIELDS);
    if (
      !nums ||
      !Array.isArray(raw.sample_nodes) ||
      raw.sample_nodes.length > 3 ||
      !raw.sample_nodes.every((n) => isSafeNonNegInt(n) && n <= 0xffffffff)
    ) {
      return;
    }
    supernodes.push({ ...nums, sample_nodes: raw.sample_nodes });
  }
  const super_edges: Record<string, number>[] = [];
  let droppedEdge = false;
  for (const raw of rawSuperEdges as unknown[]) {
    if (!isPlainObj(raw)) return;
    if (hasRefusedVisibilityRankFilter(raw)) {
      droppedAny = true;
      droppedEdge = true;
      continue;
    }
    const nums = sanitizeFiniteNumberFields(raw, ['src_comm', 'dst_comm', 'edge_count', 'flags']);
    if (!nums) return;
    super_edges.push(nums);
  }
  const global_predicate_pills = (rawPredPills as unknown[])
    .slice(0, 64)
    .filter((pill): pill is Record<string, unknown> => {
      const ok =
        isPlainObj(pill) &&
        !isNonPublicAudience(pill) &&
        !hasRefusedVisibilityRankFilter(pill) &&
        isSafeNonNegInt(pill.predicate) &&
        isSafeNonNegInt(pill.count);
      if (isPlainObj(pill) && hasRefusedVisibilityRankFilter(pill)) droppedAny = true;
      return ok;
    });
  const global_churn_pills = (rawChurnPills as unknown[])
    .slice(0, 64)
    .filter((pill): pill is Record<string, unknown> => {
      const ok =
        isPlainObj(pill) &&
        !isNonPublicAudience(pill) &&
        !hasRefusedVisibilityRankFilter(pill) &&
        Array.isArray(pill.sample_nodes) &&
        pill.sample_nodes.length <= 16 &&
        pill.sample_nodes.every((n) => isSafeNonNegInt(n) && n <= 0xffffffff);
      if (isPlainObj(pill) && hasRefusedVisibilityRankFilter(pill)) droppedAny = true;
      return ok;
    });
  const stpgcBlocked = isNonPublicAudience(rawStpgc) || hasRefusedVisibilityRankFilter(rawStpgc);
  if (hasRefusedVisibilityRankFilter(rawStpgc)) droppedAny = true;
  return withCandor(
    {
      provenance_tier: 'HYPOTHESIS_SIGNAL',
      atlas_source: result.atlas_source,
      atlas_live_compatible: result.atlas_live_compatible,
      stpgc_beta1_invariant: result.stpgc_beta1_invariant,
      nodes: result.nodes,
      edges: result.edges,
      num_supernodes: result.num_supernodes,
      num_super_edges: result.num_super_edges,
      sort_by: result.sort_by,
      top_k: result.top_k,
      stpgc: stpgcBlocked ? {} : rawStpgc,
      supernodes,
      super_edges,
      super_edges_total:
        droppedEdge || result.super_edges_total === undefined
          ? super_edges.length
          : result.super_edges_total,
      global_predicate_pills,
      global_churn_pills,
      ...(droppedAny || result.degraded === true ? { degraded: true } : {}),
    },
    result,
  );
}

function publicAuditResult(result: Record<string, unknown>): Record<string, unknown> | undefined {
  const { summary: rawSummary, ...auditEnvelope } = result;
  if (hasRefusedVisibilityRankFilter(auditEnvelope)) return;
  if (typeof result.schema_version !== 'string' || SOFT_CTRL_RE.test(result.schema_version)) return;
  if (result.provenance_tier !== 'DERIVED') return;
  const displayProvenance = sanitizeDisplayProvenance(result.displayProvenance);
  if (!displayProvenance) return;
  const summaryBlocked =
    isPlainObj(rawSummary) &&
    (isNonPublicAudience(rawSummary) || hasRefusedVisibilityRankFilter(rawSummary));
  const summaryDropped = isPlainObj(rawSummary) && hasRefusedVisibilityRankFilter(rawSummary);
  const out: Record<string, unknown> = {
    schema_version: result.schema_version.slice(0, 128),
    provenance_tier: 'DERIVED',
    displayProvenance,
    ...(isSafeNonNegInt(result.sheafConflictCycles)
      ? { sheafConflictCycles: result.sheafConflictCycles }
      : {}),
    ...(isSafeNonNegInt(result.bitemporalGluingObstructions)
      ? { bitemporalGluingObstructions: result.bitemporalGluingObstructions }
      : {}),
    ...(typeof result.truncated === 'boolean' ? { truncated: result.truncated } : {}),
    ...(typeof result.truncated_reason === 'string' && !SOFT_CTRL_RE.test(result.truncated_reason)
      ? { truncated_reason: result.truncated_reason.slice(0, 128) }
      : {}),
    ...(summaryDropped || result.degraded === true ? { degraded: true } : {}),
    ...(isPlainObj(rawSummary) && !summaryBlocked ? { summary: rawSummary } : {}),
  };
  return fitCompactRecord(withCandor(out, result), (copy) => {
    if (copy.summary !== undefined) {
      delete copy.summary;
      return true;
    }
    return false;
  });
}

function publicWitnessPackResult(
  result: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const { items: rawItems, ...witnessEnvelope } = result;
  if (hasRefusedVisibilityRankFilter(witnessEnvelope)) return;
  if (typeof result.schema_version !== 'string' || SOFT_CTRL_RE.test(result.schema_version)) return;
  if (
    typeof result.effective_provenance_tier !== 'string' ||
    !WITNESS_EFFECTIVE_TIERS.has(result.effective_provenance_tier)
  ) {
    return;
  }
  const displayProvenance = sanitizeDisplayProvenance(result.displayProvenance);
  if (!displayProvenance || !Array.isArray(rawItems)) return;
  const items = rawItems.filter(
    (item): item is Record<string, unknown> =>
      isPlainObj(item) && !isNonPublicAudience(item) && !hasRefusedVisibilityRankFilter(item),
  );
  const droppedItem = items.length !== rawItems.length;
  const out: Record<string, unknown> = {
    schema_version: result.schema_version.slice(0, 128),
    effective_provenance_tier: result.effective_provenance_tier,
    displayProvenance,
    ...(isPlainObj(result.provenanceSemiring) && !isNonPublicAudience(result.provenanceSemiring)
      ? { provenanceSemiring: result.provenanceSemiring }
      : {}),
    ...(isPlainObj(result.withholdingGate) && !isNonPublicAudience(result.withholdingGate)
      ? { withholdingGate: result.withholdingGate }
      : {}),
    items,
    ...(droppedItem || result.degraded === true ? { degraded: true } : {}),
    ...(typeof result.truncated === 'boolean' ? { truncated: result.truncated } : {}),
    ...(typeof result.truncated_reason === 'string' && !SOFT_CTRL_RE.test(result.truncated_reason)
      ? { truncated_reason: result.truncated_reason.slice(0, 128) }
      : {}),
    // Never return stale rendered markdown/CSV when any item was stripped.
    ...(!droppedItem && typeof result.rendered === 'string' ? { rendered: result.rendered } : {}),
  };
  return fitCompactRecord(withCandor(out, result), (copy) => {
    if (typeof copy.rendered === 'string' && copy.rendered.length > 0) {
      const nextLen = Math.floor(copy.rendered.length / 2);
      copy.rendered = nextLen > 0 ? copy.rendered.slice(0, nextLen) : '';
      return true;
    }
    if (Array.isArray(copy.items) && copy.items.length > 0) {
      copy.items = copy.items.slice(0, Math.floor(copy.items.length / 2));
      return true;
    }
    return false;
  });
}

function sanitizeCycleWitness(raw: unknown): Record<string, unknown> | undefined {
  if (!isPlainObj(raw)) return undefined;
  if (
    !isUintBelow(raw.edge_idx, SHEAF_MAX_EDGES) ||
    !isUintBelow(raw.u, SHEAF_MAX_NODES) ||
    !isUintBelow(raw.v, SHEAF_MAX_NODES) ||
    typeof raw.energy !== 'number' ||
    !Number.isFinite(raw.energy) ||
    raw.energy < 0 ||
    typeof raw.contradicted !== 'boolean' ||
    !isUintBelow(raw.worst_axis, SHEAF_MAX_DIM)
  ) {
    return undefined;
  }
  return {
    edge_idx: raw.edge_idx,
    u: raw.u,
    v: raw.v,
    energy: raw.energy,
    contradicted: raw.contradicted,
    worst_axis: raw.worst_axis,
  };
}

/** Never forward an engine's free-form metadata, labels, or hidden row values. */
export function publicGraphResult(
  capability: GraphCapability,
  result: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (capability === 'graph_rpq') return publicRpqResult(result);
  if (capability === 'graph_macro') return publicMacroResult(result);
  if (capability === 'graph_audit') return publicAuditResult(result);
  if (capability === 'graph_witness_pack') return publicWitnessPackResult(result);
  if (capability === 'graph_sheaf_audit') {
    if (isNonPublicAudience(result) || hasRefusedVisibilityRankFilter(result)) return;
    if (
      isSafeNonNegInt(result.n_nodes) &&
      result.n_nodes <= SHEAF_MAX_NODES &&
      isSafeNonNegInt(result.n_edges) &&
      result.n_edges <= SHEAF_MAX_EDGES &&
      isSafeNonNegInt(result.bridge_count) &&
      isSafeNonNegInt(result.bcc_count) &&
      isSafeNonNegInt(result.fundamental_cycles_checked) &&
      typeof result.max_holonomy_energy === 'number' &&
      Number.isFinite(result.max_holonomy_energy) &&
      result.max_holonomy_energy >= 0 &&
      typeof result.max_norm_drift === 'number' &&
      Number.isFinite(result.max_norm_drift) &&
      result.max_norm_drift >= 0 &&
      typeof result.is_consistent === 'boolean' &&
      Array.isArray(result.contradicted_edges) &&
      result.contradicted_edges.length <= SHEAF_MAX_EDGES &&
      result.contradicted_edges.every((edgeIdx) => isUintBelow(edgeIdx, SHEAF_MAX_EDGES)) &&
      Array.isArray(result.cycle_witnesses) &&
      Array.isArray(result.contradicted_cycles) &&
      typeof result.witnesses_truncated === 'boolean'
    ) {
      const cycleWitnesses: Record<string, unknown>[] = [];
      for (const item of result.cycle_witnesses) {
        const clean = sanitizeCycleWitness(item);
        if (!clean) return;
        cycleWitnesses.push(clean);
      }
      const contradictedCycles: Record<string, unknown>[] = [];
      for (const item of result.contradicted_cycles) {
        const clean = sanitizeCycleWitness(item);
        if (!clean) return;
        contradictedCycles.push(clean);
      }
      return fitCompactRecord(
        withCandor(
          {
            n_nodes: result.n_nodes,
            n_edges: result.n_edges,
            bridge_count: result.bridge_count,
            bcc_count: result.bcc_count,
            fundamental_cycles_checked: result.fundamental_cycles_checked,
            max_holonomy_energy: result.max_holonomy_energy,
            max_norm_drift: result.max_norm_drift,
            is_consistent: result.is_consistent,
            contradicted_edges: [...(result.contradicted_edges as number[])],
            cycle_witnesses: cycleWitnesses,
            contradicted_cycles: contradictedCycles,
            witnesses_truncated: result.witnesses_truncated,
          },
          result,
        ),
        (copy) => {
          if (Array.isArray(copy.cycle_witnesses) && copy.cycle_witnesses.length > 0) {
            copy.cycle_witnesses = copy.cycle_witnesses.slice(
              0,
              Math.floor(copy.cycle_witnesses.length / 2),
            );
            copy.witnesses_truncated = true;
            return true;
          }
          if (Array.isArray(copy.contradicted_cycles) && copy.contradicted_cycles.length > 0) {
            copy.contradicted_cycles = copy.contradicted_cycles.slice(
              0,
              Math.floor(copy.contradicted_cycles.length / 2),
            );
            copy.witnesses_truncated = true;
            return true;
          }
          if (Array.isArray(copy.contradicted_edges) && copy.contradicted_edges.length > 0) {
            copy.contradicted_edges = copy.contradicted_edges.slice(
              0,
              Math.floor(copy.contradicted_edges.length / 2),
            );
            copy.witnesses_truncated = true;
            return true;
          }
          return false;
        },
      );
    }
    if (
      typeof result.dim === 'number' &&
      Number.isSafeInteger(result.dim) &&
      result.dim >= SHEAF_MIN_DIM &&
      result.dim <= SHEAF_MAX_DIM &&
      typeof result.energy === 'number' &&
      Number.isFinite(result.energy) &&
      result.energy >= 0 &&
      typeof result.is_consistent === 'boolean' &&
      (result.mode === 'basis_max' || result.mode === 'single_probe') &&
      typeof result.tol === 'number' &&
      Number.isFinite(result.tol) &&
      result.tol >= 0 &&
      isSafeNonNegInt(result.transport_count) &&
      result.transport_count <= SHEAF_MAX_EDGES
    ) {
      return withCandor(
        {
          dim: result.dim,
          energy: result.energy,
          is_consistent: result.is_consistent,
          mode: result.mode,
          tol: result.tol,
          transport_count: result.transport_count,
        },
        result,
      );
    }
    return;
  }
  if (capability === 'graph_hodge_cut') {
    if (
      ![
        result.total_energy,
        result.cyclic_energy,
        result.frustration_energy,
        result.cyclic_fraction,
      ].every((v) => typeof v === 'number' && Number.isFinite(v)) ||
      result.frustration_energy !== result.cyclic_energy ||
      typeof result.method_used !== 'string' ||
      !HODGE_METHODS.has(result.method_used) ||
      !Array.isArray(result.warnings) ||
      result.warnings.length > HODGE_MAX_WARNINGS ||
      !result.warnings.every(
        (warning) => typeof warning === 'string' && warning.length <= HODGE_MAX_WARNING_CHARS,
      ) ||
      !Array.isArray(result.cuts) ||
      result.cuts.length > HODGE_MAX_EDGES
    )
      return;
    const cuts: Record<string, number>[] = [];
    for (const raw of result.cuts) {
      if (
        !raw ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        !isUintBelow(raw.edge_idx, HODGE_MAX_EDGES) ||
        !isUintBelow(raw.u, HODGE_MAX_NODES) ||
        !isUintBelow(raw.v, HODGE_MAX_NODES) ||
        raw.u >= raw.v ||
        ![raw.leverage, raw.energy_drop, raw.drop_fraction].every(
          (v) => typeof v === 'number' && Number.isFinite(v),
        )
      )
        return;
      cuts.push({
        edge_idx: raw.edge_idx,
        u: raw.u,
        v: raw.v,
        leverage: raw.leverage,
        energy_drop: raw.energy_drop,
        drop_fraction: raw.drop_fraction,
      });
    }
    return withCandor(
      {
        total_energy: result.total_energy,
        cyclic_energy: result.cyclic_energy,
        frustration_energy: result.frustration_energy,
        cyclic_fraction: result.cyclic_fraction,
        method_used: result.method_used,
        warnings: [...result.warnings],
        cuts,
      },
      result,
    );
  }
  const output: Record<string, unknown> = {};
  const ids = (v: unknown, min: number, max: number) =>
    Array.isArray(v) &&
    v.length >= min &&
    v.length <= max &&
    v.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff);
  for (const key of [
    'totalCount',
    'expandedMids',
    'skippedHubCount',
    'fsgxFiltered',
    'bytesRead',
    'dirReads',
    'maxHubDegree',
    'precomputedK',
  ]) {
    if (Number.isSafeInteger(result[key])) output[key] = result[key];
  }
  for (const key of ['truncated', 'calibrated_fdr'])
    if (typeof result[key] === 'boolean') output[key] = result[key];
  if (capability === 'graph_sparql' || capability === 'graph_four_cycle') {
    const key = capability === 'graph_sparql' ? 'bindings' : 'cycles';
    const rows = result[key];
    if (
      !Array.isArray(rows) ||
      rows.length > 100 ||
      !rows.every((row) => (key === 'cycles' ? ids(row, 4, 4) : ids(row, 1, 3)))
    )
      return;
    output[key] = rows;
    if (key === 'bindings' && result.scores !== undefined) {
      if (
        !Array.isArray(result.scores) ||
        result.scores.length !== rows.length ||
        !result.scores.every(Number.isFinite)
      )
        return;
      output.scores = result.scores;
    }
  } else {
    if (!Array.isArray(result.candidates) || result.candidates.length > 100) return;
    const candidates: Record<string, unknown>[] = [];
    for (const raw of result.candidates) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const row: Record<string, unknown> = {};
      if (capability === 'graph_scout_links') {
        if (!ids(raw.nodes, 2, 2)) return;
        row.nodes = raw.nodes;
        if (raw.shared_neighbors !== undefined) {
          if (!ids(raw.shared_neighbors, 0, 256)) return;
          row.shared_neighbors = raw.shared_neighbors;
        }
      } else {
        if (!ids([raw.u, raw.v], 2, 2)) return;
        row.u = raw.u;
        row.v = raw.v;
      }
      for (const key of [
        'score',
        'ra_est',
        'cm_null',
        'cos_est',
        'shared_neighbor_count',
        'ra_score',
      ])
        if (Number.isFinite(raw[key])) row[key] = raw[key];
      if (typeof raw.already_linked === 'boolean') row.already_linked = raw.already_linked;
      candidates.push(row);
    }
    output.candidates = candidates;
  }
  return withCandor(output, result);
}
