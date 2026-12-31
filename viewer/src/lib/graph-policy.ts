import { validateJsonSchema } from './json-schema';

const mask = { type: 'integer', minimum: 0, maximum: 255 } as const;
const sentinel = { type: 'integer', minimum: -128, maximum: 0 } as const;
const day = {
  type: 'integer',
  minimum: Number.MIN_SAFE_INTEGER,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;

/** Keep the public request shape and the worker's input checks together. */
export const fsgxPolicySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    blockConduitTransit: { type: 'boolean' },
    allowConduitEndpoints: { type: 'boolean' },
    excludeSentinels: { type: 'boolean' },
    minSentinelCode: sentinel,
    maxSentinelCode: sentinel,
    rejectPositiveSentinels: { type: 'boolean', const: true },
    requiredFlagsMask: mask,
    requireConduitMask: mask,
    forbiddenFlagsMask: mask,
    excludeConduitMask: mask,
    neverTraverseMask: mask,
    asOfDay: { ...day, maximum: Number.MAX_SAFE_INTEGER - 1 },
    queryStartDay: day,
    queryEndDay: day,
    includePossibleOverlap: { type: 'boolean' },
    useFsgxWeights: { type: 'boolean' },
  },
} as const;

type Fields = typeof fsgxPolicySchema.properties;
export type FsgxPolicy = {
  [K in keyof Fields]?: Fields[K]['type'] extends 'boolean' ? boolean : number;
};

export function isFsgxPolicy(value: unknown): value is FsgxPolicy {
  if (!validateJsonSchema(fsgxPolicySchema, value)) return false;
  const policy = value as FsgxPolicy;
  if (policy.requiredFlagsMask !== undefined && policy.requireConduitMask !== undefined)
    return false;
  if (policy.forbiddenFlagsMask !== undefined && policy.excludeConduitMask !== undefined)
    return false;
  const { queryStartDay, queryEndDay, asOfDay, minSentinelCode, maxSentinelCode } = policy;
  if (queryStartDay !== undefined || queryEndDay !== undefined) {
    if (
      asOfDay !== undefined ||
      queryStartDay === undefined ||
      queryEndDay === undefined ||
      queryStartDay >= queryEndDay
    )
      return false;
  }
  if (
    minSentinelCode !== undefined &&
    maxSentinelCode !== undefined &&
    minSentinelCode > maxSentinelCode
  )
    return false;
  // Sentinel weights are missing. A range includes sentinels unless explicitly excluded.
  const exclude =
    policy.excludeSentinels ?? (minSentinelCode === undefined && maxSentinelCode === undefined);
  return !policy.useFsgxWeights || exclude;
}

// Omit excludeSentinels: the engine still excludes sentinels when present,
// while explicit excludeSentinels: true rejects conduit-only sidecars with HTTP 501.
export const defaultGraphPolicy = Object.freeze({
  blockConduitTransit: true,
  allowConduitEndpoints: true,
});

export const isGraphHeaderSize = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function hasGraphExtMeta(graph: {
  hasExtMeta?: unknown;
  fsgxHeaderBytes?: unknown;
}): boolean {
  return graph.hasExtMeta === true || isGraphHeaderSize(graph.fsgxHeaderBytes);
}

export const graphEdgeIdsSchema = {
  type: 'array',
  items: { type: 'string', pattern: '\\S' },
  maxItems: 64,
} as const;

export const isGraphEdgeIds = (value: unknown): value is string[] =>
  validateJsonSchema(graphEdgeIdsSchema, value);

export const observedSchema = day;
export const graphClocks = {
  currentOnly: { type: 'boolean' },
  asOfYear: { type: ['integer', 'null'], minimum: 0, maximum: 9999 },
  observed: observedSchema,
  asOf: { type: 'array', minItems: 2, maxItems: 2, items: observedSchema },
} as const;

export function validGraphClocks({
  currentOnly,
  asOfYear,
  asOf,
  observed,
}: {
  currentOnly?: unknown;
  asOfYear?: unknown;
  asOf?: unknown;
  observed?: unknown;
}): boolean {
  if (currentOnly !== undefined && typeof currentOnly !== 'boolean') return false;
  if (observed !== undefined && !Number.isSafeInteger(observed)) return false;
  if (asOf !== undefined) {
    if (
      !Array.isArray(asOf) ||
      asOf.length !== 2 ||
      !asOf.every(Number.isSafeInteger) ||
      (asOfYear !== undefined && asOfYear !== asOf[0]) ||
      (observed !== undefined && observed !== asOf[1])
    )
      return false;
    [asOfYear, observed] = asOf;
  }
  if (
    asOfYear != null &&
    (typeof asOfYear !== 'number' || !Number.isInteger(asOfYear) || asOfYear < 0 || asOfYear > 9999)
  )
    return false;
  return currentOnly !== true || (observed === undefined && asOfYear == null);
}

// A year-only query must include superseded edges. The engine otherwise defaults to current records.
export function withGraphClockDefaults<T extends { currentOnly?: unknown; asOfYear?: unknown }>(
  options: T,
): T {
  return options.asOfYear != null && options.currentOnly === undefined
    ? { ...options, currentOnly: false }
    : options;
}

export function validEdgeTypeLimit(
  { maxPerEdgeType, cursor }: { maxPerEdgeType?: unknown; cursor?: unknown },
  maximum: number,
): boolean {
  return (
    maxPerEdgeType === undefined ||
    (cursor == null &&
      typeof maxPerEdgeType === 'number' &&
      Number.isSafeInteger(maxPerEdgeType) &&
      maxPerEdgeType >= 1 &&
      maxPerEdgeType <= maximum)
  );
}

const common = ['direction', 'edgeIds', 'fsgxPolicy', ...Object.keys(graphClocks), 'limit'];
export const graphRequestFields = {
  neighbors: new Set([...common, 'node', 'cursor', 'maxPerEdgeType']),
  paths: new Set([...common, 'start', 'target', 'targetDataset', 'minHops', 'maxHops']),
};
