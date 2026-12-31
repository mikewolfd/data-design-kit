import { fsgxPolicySchema, isFsgxPolicy, observedSchema } from './graph-policy';
import { validateJsonSchema, type JsonSchemaObject } from './json-schema';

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
  }
}

/** Never forward an engine's free-form metadata, labels, or hidden row values. */
export function publicGraphResult(
  capability: GraphCapability,
  result: Record<string, unknown>,
): Record<string, unknown> | undefined {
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
  return output;
}
