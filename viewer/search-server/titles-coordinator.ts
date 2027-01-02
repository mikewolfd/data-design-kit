/**
 * Pure, DI-injected coordinator wiring Speculative Wave 0 (`speculative-wave0.ts`),
 * parallel 16-shard Service Binding fanout (`TITLES_SHARD_0..15`), and fail-closed
 * Tier-C delta-ring freshness/revocation (`delta-ring.ts`).
 *
 * Dependency tier: Worker / Web-standard runtime only (zero Node or third-party imports).
 */
import {
  mergeDeltaRing,
  RevocationStateUnavailableError,
  type DeltaRingDeps,
  type DeltaRingDiagnostics,
  type DeltaRingDoc,
  type MergedDeltaRingDoc,
} from './delta-ring';
import {
  isValidQueryVector,
  runSpeculativeWave0,
  type ExactResolveOutcome,
  type QueryEncodeResult,
  type SpqvHit,
  type Wave0Context,
  type Wave0Diagnostics,
} from './speculative-wave0';
import {
  DEFAULT_TITLES_SHARD_TOP_K,
  MAX_TITLES_SHARD_COUNT,
  MAX_TITLES_SHARD_TOP_K,
  TITLES_SHARD_PROTOCOL_VERSION,
  TITLES_SHARD_RESPONSE_SCHEMA,
  TITLES_SHARD_SCORE_PATH,
  type TitlesShardHit,
  type QueryVectorSpace,
} from './titles-shard-serve';

export const DEFAULT_TITLES_SHARD_COUNT = 16;
export const DEFAULT_TITLES_SHARD_TIMEOUT_MS = 250;
export const MIN_TITLES_SHARD_TIMEOUT_MS = 25;
export const MAX_TITLES_SHARD_TIMEOUT_MS = 5000;
const TITLES_SHARD_INTERNAL_ORIGIN = 'https://titles-shard.internal';
const RELEASE_DIGEST_RE = /^[a-f0-9]{64}$/;

export type TitlesShardBinding = {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
};

export type TitlesShardEnvMap = {
  TITLES_SHARD_ENABLED?: string;
  TITLES_SHARD_COUNT?: string;
  TITLES_SHARD_TIMEOUT_MS?: string;
  TITLES_SHARD_0?: TitlesShardBinding;
  TITLES_SHARD_1?: TitlesShardBinding;
  TITLES_SHARD_2?: TitlesShardBinding;
  TITLES_SHARD_3?: TitlesShardBinding;
  TITLES_SHARD_4?: TitlesShardBinding;
  TITLES_SHARD_5?: TitlesShardBinding;
  TITLES_SHARD_6?: TitlesShardBinding;
  TITLES_SHARD_7?: TitlesShardBinding;
  TITLES_SHARD_8?: TitlesShardBinding;
  TITLES_SHARD_9?: TitlesShardBinding;
  TITLES_SHARD_10?: TitlesShardBinding;
  TITLES_SHARD_11?: TitlesShardBinding;
  TITLES_SHARD_12?: TitlesShardBinding;
  TITLES_SHARD_13?: TitlesShardBinding;
  TITLES_SHARD_14?: TitlesShardBinding;
  TITLES_SHARD_15?: TitlesShardBinding;
  [key: string]: unknown;
};

export type DiscoveredTitlesShards = {
  expectedCount: number;
  bindings: Array<{ shardId: number; binding: TitlesShardBinding }>;
  missingIndices: number[];
  complete: boolean;
};

export type DegradedShardRecord = {
  shardId: number;
  reason: string;
  status?: number;
};

export type TitlesCoordinatorDeps<TExact = unknown, TLex = unknown> = {
  exactResolve?: (ctx: Wave0Context) => Promise<ExactResolveOutcome<TExact> | null>;
  spqvLookup?: (ctx: Wave0Context) => Promise<SpqvHit | null>;
  encodeQuery?: (ctx: Wave0Context) => Promise<QueryEncodeResult | null>;
  lexicalFetch?: (ctx: Wave0Context) => Promise<TLex>;
  loadRevocationState?: DeltaRingDeps<TitlesShardHit>['loadRevocationState'];
  loadHotTip?: DeltaRingDeps<TitlesShardHit>['loadHotTip'];
  /** Optional visibility rank override per docId (defaults to `0` for verified public shard hits). */
  resolveVisibilityRank?: (docId: number) => number;
  now?: () => number;
};

export type TitlesCoordinatorInput<TExact = unknown, TLex = unknown> = {
  query: string;
  queryVector?: readonly number[] | Float32Array;
  querySpace?: QueryVectorSpace;
  pcaBasisSha256?: string;
  expectedDim?: number;
  topK?: number;
  qConst?: number;
  releaseDigest?: string;
  env: TitlesShardEnvMap;
  deps?: TitlesCoordinatorDeps<TExact, TLex>;
  signal?: AbortSignal;
  expectedShardCount?: number;
  shardTimeoutMs?: number;
  allowPartialBindings?: boolean;
  maxTipAgeMs?: number;
};

export type TitlesCoordinatorResult<TExact = unknown, TLex = unknown> =
  | {
      kind: 'exact_short_circuit';
      exact: TExact;
      degraded: false;
      shortCircuited: true;
      shardsContacted: 0;
      shardsSucceeded: 0;
      degradedShards: DegradedShardRecord[];
      allShardsFailed: false;
      denseUnavailable: false;
      vectorSource: 'none';
      wave0: Wave0Diagnostics;
    }
  | {
      kind: 'error';
      status: 400 | 503;
      code:
        | 'titles_shards_incomplete'
        | 'invalid_release_digest'
        | 'invalid_top_k'
        | 'revocation_unavailable';
      message: string;
    }
  | {
      kind: 'hybrid';
      hits: MergedDeltaRingDoc<TitlesShardHit>[];
      lexical: TLex | undefined;
      releaseDigest: string | undefined;
      degraded: boolean;
      shortCircuited: false;
      shardsContacted: number;
      shardsSucceeded: number;
      degradedShards: DegradedShardRecord[];
      allShardsFailed: boolean;
      denseUnavailable: boolean;
      vectorSource: 'spqv' | 'encoder' | 'none';
      wave0: Wave0Diagnostics;
      deltaRing?: DeltaRingDiagnostics;
    };

function resolveShardCount(env: TitlesShardEnvMap, explicit?: number): number {
  if (explicit !== undefined) {
    if (!Number.isSafeInteger(explicit) || explicit < 1 || explicit > MAX_TITLES_SHARD_COUNT) {
      throw new RangeError(
        `expectedShardCount must be an integer in [1, ${MAX_TITLES_SHARD_COUNT}], got ${String(explicit)}`,
      );
    }
    return explicit;
  }
  const raw = env.TITLES_SHARD_COUNT;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_TITLES_SHARD_COUNT) {
      return parsed;
    }
  }
  return DEFAULT_TITLES_SHARD_COUNT;
}

/** Resolves the per-shard timeout clamped to `[25, 5000]` ms (defaults to `250`). */
export function resolveTitlesShardTimeoutMs(
  envTimeoutRaw: string | undefined,
  explicitTimeoutMs: number | undefined,
): number {
  if (
    typeof explicitTimeoutMs === 'number' &&
    Number.isFinite(explicitTimeoutMs) &&
    explicitTimeoutMs >= 1
  ) {
    return Math.min(
      MAX_TITLES_SHARD_TIMEOUT_MS,
      Math.max(MIN_TITLES_SHARD_TIMEOUT_MS, Math.floor(explicitTimeoutMs)),
    );
  }
  if (typeof envTimeoutRaw === 'string' && /^\d+$/.test(envTimeoutRaw.trim())) {
    const parsed = Number(envTimeoutRaw.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      return Math.min(MAX_TITLES_SHARD_TIMEOUT_MS, Math.max(MIN_TITLES_SHARD_TIMEOUT_MS, parsed));
    }
  }
  return DEFAULT_TITLES_SHARD_TIMEOUT_MS;
}

/** Discovers named `TITLES_SHARD_0..N-1` Service Bindings without touching `VPACK_CONTAINER`. */
export function discoverTitlesShardBindings(
  env: TitlesShardEnvMap,
  expectedCount?: number,
): DiscoveredTitlesShards {
  const count = resolveShardCount(env, expectedCount);
  const bindings: Array<{ shardId: number; binding: TitlesShardBinding }> = [];
  const missingIndices: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const candidate = env[`TITLES_SHARD_${i}`];
    if (
      candidate &&
      typeof candidate === 'object' &&
      typeof (candidate as TitlesShardBinding).fetch === 'function'
    ) {
      bindings.push({ shardId: i, binding: candidate as TitlesShardBinding });
    } else {
      missingIndices.push(i);
    }
  }
  return {
    expectedCount: count,
    bindings,
    missingIndices,
    complete: missingIndices.length === 0,
  };
}

function combineAbortSignals(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('shard_timeout', 'TimeoutError')),
    timeoutMs,
  );
  const onParentAbort = () => {
    controller.abort(parent?.reason);
  };
  if (parent) {
    if (parent.aborted) {
      clearTimeout(timer);
      controller.abort(parent.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
    parent.addEventListener('abort', onParentAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (parent) parent.removeEventListener('abort', onParentAbort);
    },
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type ShardFanoutOutput = {
  hits: TitlesShardHit[];
  releaseDigest: string | undefined;
  shardsContacted: number;
  shardsSucceeded: number;
  degradedShards: DegradedShardRecord[];
};

function mergeHitsTopK(hits: readonly TitlesShardHit[], topK: number): TitlesShardHit[] {
  const bestByDocId = new Map<number, number>();
  for (const hit of hits) {
    const prev = bestByDocId.get(hit.docId);
    if (prev === undefined || hit.score > prev) {
      bestByDocId.set(hit.docId, hit.score);
    }
  }
  const merged: TitlesShardHit[] = [];
  for (const [docId, score] of bestByDocId.entries()) {
    merged.push({ docId, score });
  }
  merged.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.docId - b.docId));
  return merged.length > topK ? merged.slice(0, topK) : merged;
}

async function fanoutTitlesShards(params: {
  bindings: ReadonlyArray<{ shardId: number; binding: TitlesShardBinding }>;
  vector: readonly number[] | Float32Array;
  querySpace?: QueryVectorSpace;
  pcaBasisSha256?: string;
  topK: number;
  qConst?: number;
  expectedReleaseDigest?: string;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<ShardFanoutOutput> {
  const {
    bindings,
    vector,
    querySpace,
    pcaBasisSha256,
    topK,
    qConst,
    expectedReleaseDigest,
    timeoutMs,
    signal,
  } = params;
  const payload = JSON.stringify({
    schema: 'fast-search/titles-shard-request',
    version: TITLES_SHARD_PROTOCOL_VERSION,
    queryVector: Array.from(vector),
    querySpace: querySpace ?? 'raw',
    ...(pcaBasisSha256 !== undefined ? { pcaBasisSha256 } : {}),
    topK,
    ...(qConst !== undefined ? { qConst } : {}),
    ...(expectedReleaseDigest !== undefined ? { releaseDigest: expectedReleaseDigest } : {}),
  });

  // Dispatch ALL N named shards simultaneously via Promise.allSettled.
  const settled = await Promise.allSettled(
    bindings.map(async ({ shardId, binding }) => {
      const combined = combineAbortSignals(signal, timeoutMs);
      try {
        const res = await binding.fetch(
          new Request(`${TITLES_SHARD_INTERNAL_ORIGIN}${TITLES_SHARD_SCORE_PATH}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-audience-scope': 'public',
            },
            body: payload,
            signal: combined.signal,
          }),
        );
        if (res.status !== 200) {
          await res.body?.cancel?.().catch(() => {});
          return {
            ok: false as const,
            shardId,
            status: res.status,
            reason: res.status === 409 ? 'release_digest_mismatch' : `http_${res.status}`,
          };
        }
        let body: unknown;
        try {
          body = await res.json();
        } catch {
          return { ok: false as const, shardId, status: res.status, reason: 'invalid_json' };
        }
        if (
          !isPlainRecord(body) ||
          body.schema !== TITLES_SHARD_RESPONSE_SCHEMA ||
          body.version !== TITLES_SHARD_PROTOCOL_VERSION ||
          body.shardId !== shardId ||
          typeof body.releaseDigest !== 'string' ||
          !RELEASE_DIGEST_RE.test(body.releaseDigest) ||
          !Array.isArray(body.hits)
        ) {
          return { ok: false as const, shardId, status: res.status, reason: 'invalid_schema' };
        }
        const hits: TitlesShardHit[] = [];
        for (const item of body.hits) {
          if (
            isPlainRecord(item) &&
            typeof item.docId === 'number' &&
            Number.isInteger(item.docId) &&
            item.docId >= 0 &&
            item.docId <= 0xffffffff &&
            typeof item.score === 'number' &&
            Number.isFinite(item.score)
          ) {
            hits.push({ docId: item.docId, score: item.score });
          }
        }
        return { ok: true as const, shardId, releaseDigest: body.releaseDigest, hits };
      } catch (err) {
        const isTimeout =
          (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
          combined.signal.aborted;
        return {
          ok: false as const,
          shardId,
          reason: isTimeout ? 'timeout' : 'network_error',
        };
      } finally {
        combined.cleanup();
      }
    }),
  );

  const degradedShards: DegradedShardRecord[] = [];
  const validByDigest = new Map<string, Array<{ shardId: number; hits: TitlesShardHit[] }>>();

  for (const outcome of settled) {
    if (outcome.status === 'rejected') {
      degradedShards.push({ shardId: -1, reason: 'network_error' });
      continue;
    }
    const item = outcome.value;
    if (!item.ok) {
      degradedShards.push({
        shardId: item.shardId,
        reason: item.reason,
        ...(item.status !== undefined ? { status: item.status } : {}),
      });
      continue;
    }
    if (expectedReleaseDigest !== undefined && item.releaseDigest !== expectedReleaseDigest) {
      degradedShards.push({ shardId: item.shardId, reason: 'release_digest_mismatch' });
      continue;
    }
    let group = validByDigest.get(item.releaseDigest);
    if (!group) {
      group = [];
      validByDigest.set(item.releaseDigest, group);
    }
    group.push({ shardId: item.shardId, hits: item.hits });
  }

  let agreedDigest: string | undefined = expectedReleaseDigest;
  let winningReason: 'release_digest_mismatch' | 'release_digest_tie' = 'release_digest_mismatch';
  if (agreedDigest === undefined && validByDigest.size > 0) {
    // Select the strict majority digest when unpinned so one stale shard cannot poison fresh siblings.
    const ranked = [...validByDigest.entries()].sort((a, b) => b[1].length - a[1].length);
    if (ranked.length >= 2 && ranked[0]![1].length === ranked[1]![1].length) {
      agreedDigest = undefined;
      winningReason = 'release_digest_tie';
    } else {
      agreedDigest = ranked[0]![0];
    }
  }

  const allHits: TitlesShardHit[] = [];
  let shardsSucceeded = 0;
  for (const [digest, group] of validByDigest.entries()) {
    if (agreedDigest !== undefined && digest === agreedDigest) {
      shardsSucceeded += group.length;
      for (const entry of group) {
        for (const hit of entry.hits) allHits.push(hit);
      }
    } else {
      for (const entry of group) {
        degradedShards.push({ shardId: entry.shardId, reason: winningReason });
      }
    }
  }

  return {
    hits: mergeHitsTopK(allHits, bindings.length * topK),
    releaseDigest: agreedDigest,
    shardsContacted: bindings.length,
    shardsSucceeded,
    degradedShards,
  };
}

/**
 * Coordinates Speculative Wave 0, parallel `TITLES_SHARD_0..N-1` scoring, deterministic
 * Top-K merge, and fail-closed Tier-C delta-ring freshness/revocation enforcement.
 */
export async function runTitlesCoordinatorSearch<TExact = unknown, TLex = unknown>(
  input: TitlesCoordinatorInput<TExact, TLex>,
): Promise<TitlesCoordinatorResult<TExact, TLex>> {
  const topK = input.topK ?? DEFAULT_TITLES_SHARD_TOP_K;
  if (!Number.isSafeInteger(topK) || topK < 1 || topK > MAX_TITLES_SHARD_TOP_K) {
    return {
      kind: 'error',
      status: 400,
      code: 'invalid_top_k',
      message: `topK must be an integer in [1, ${MAX_TITLES_SHARD_TOP_K}].`,
    };
  }
  if (input.releaseDigest !== undefined && !RELEASE_DIGEST_RE.test(input.releaseDigest)) {
    return {
      kind: 'error',
      status: 400,
      code: 'invalid_release_digest',
      message: 'releaseDigest must be a 64-character lowercase hex SHA-256 string.',
    };
  }

  const discovered = discoverTitlesShardBindings(input.env, input.expectedShardCount);
  if (!discovered.complete && !input.allowPartialBindings) {
    return {
      kind: 'error',
      status: 503,
      code: 'titles_shards_incomplete',
      message: `Missing titles shard bindings: ${discovered.missingIndices.join(', ')}.`,
    };
  }

  const timeoutMs = resolveTitlesShardTimeoutMs(
    input.env.TITLES_SHARD_TIMEOUT_MS,
    input.shardTimeoutMs,
  );
  const deps = input.deps ?? {};
  const callerVector =
    input.queryVector !== undefined && isValidQueryVector(input.queryVector, input.expectedDim)
      ? input.queryVector
      : undefined;

  let exactRevocationError: RevocationStateUnavailableError | undefined;
  const guardedExactResolve =
    deps.exactResolve && deps.loadRevocationState
      ? async (ctx: Wave0Context): Promise<ExactResolveOutcome<TExact> | null> => {
          const outcome = await deps.exactResolve!(ctx);
          if (!outcome || !outcome.matched || !outcome.pinned) return outcome;
          const rec: Record<string, unknown> = isPlainRecord(outcome.result) ? outcome.result : {};
          const rawDocId =
            typeof rec.docId === 'string' && rec.docId.length > 0
              ? rec.docId
              : typeof rec.docId === 'number' && Number.isSafeInteger(rec.docId)
                ? String(rec.docId)
                : Array.isArray(rec.key) && rec.key.length > 0
                  ? rec.key.map(String).join(':')
                  : `exact:${input.query}`;
          const rawNodeId =
            typeof rec.nodeId === 'number' && Number.isSafeInteger(rec.nodeId) && rec.nodeId >= 0
              ? rec.nodeId
              : typeof rec.docId === 'number' && Number.isSafeInteger(rec.docId) && rec.docId >= 0
                ? rec.docId
                : undefined;
          const visRank = Object.hasOwn(rec, 'visibility_rank')
            ? (rec.visibility_rank as number)
            : rawNodeId !== undefined && deps.resolveVisibilityRank
              ? deps.resolveVisibilityRank(rawNodeId)
              : 0;
          try {
            const checked = await mergeDeltaRing<TExact>(
              [
                {
                  docId: rawDocId,
                  ...(rawNodeId !== undefined ? { nodeId: rawNodeId } : {}),
                  score: 1,
                  visibility_rank: visRank,
                  ...(Object.hasOwn(rec, 'statutory_takedown')
                    ? { statutory_takedown: rec.statutory_takedown as boolean }
                    : {}),
                  ...(Object.hasOwn(rec, 'revoked') ? { revoked: rec.revoked as boolean } : {}),
                  payload: outcome.result,
                },
              ],
              {
                loadRevocationState: deps.loadRevocationState!,
                now: deps.now,
              },
              {
                limit: 1,
                ...(input.maxTipAgeMs !== undefined ? { maxTipAgeMs: input.maxTipAgeMs } : {}),
                signal: ctx.signal,
              },
            );
            const surviving = checked.docs.find(
              (doc) => doc.source === 'base' && doc.docId === rawDocId,
            );
            return surviving ? outcome : { matched: false };
          } catch (err) {
            if (err instanceof RevocationStateUnavailableError) {
              exactRevocationError = err;
              return { matched: false };
            }
            throw err;
          }
        }
      : deps.exactResolve;

  const wave0 = await runSpeculativeWave0<TExact, TLex, ShardFanoutOutput>(
    {
      exactResolve: guardedExactResolve,
      spqvLookup: callerVector
        ? async () => ({ vector: callerVector, key: 'caller_vector' })
        : deps.spqvLookup,
      encodeQuery: callerVector ? undefined : deps.encodeQuery,
      lexicalFetch: deps.lexicalFetch,
      denseFanout: async (vector, ctx) => {
        const combinedSignal = input.signal
          ? combineCallerAndWave0Signal(input.signal, ctx.signal)
          : { signal: ctx.signal, cleanup: () => {} };
        try {
          return await fanoutTitlesShards({
            bindings: discovered.bindings,
            vector,
            querySpace: input.querySpace,
            pcaBasisSha256: input.pcaBasisSha256,
            topK,
            qConst: input.qConst,
            expectedReleaseDigest: input.releaseDigest,
            timeoutMs,
            signal: combinedSignal.signal,
          });
        } finally {
          combinedSignal.cleanup();
        }
      },
      now: deps.now,
    },
    {
      expectedDim: input.expectedDim,
      abortEncoderOnSpqvHit: true,
    },
  );

  if (exactRevocationError) {
    return {
      kind: 'error',
      status: 503,
      code: 'revocation_unavailable',
      message: exactRevocationError.message,
    };
  }

  if (wave0.kind === 'exact_short_circuit') {
    return {
      kind: 'exact_short_circuit',
      exact: wave0.exact,
      degraded: false,
      shortCircuited: true,
      shardsContacted: 0,
      shardsSucceeded: 0,
      degradedShards: [],
      allShardsFailed: false,
      denseUnavailable: false,
      vectorSource: 'none',
      wave0: wave0.diagnostics,
    };
  }

  const dense = wave0.dense;
  const degradedShards: DegradedShardRecord[] = [
    ...discovered.missingIndices.map((shardId) => ({ shardId, reason: 'binding_missing' })),
    ...(dense?.degradedShards ?? []),
  ];
  const shardsContacted = dense?.shardsContacted ?? 0;
  const shardsSucceeded = dense?.shardsSucceeded ?? 0;
  const allShardsFailed = shardsContacted > 0 && shardsSucceeded === 0;
  const denseUnavailable =
    wave0.vectorSource === 'none' ||
    wave0.diagnostics.branches.encoder.status === 'error' ||
    wave0.diagnostics.branches.dense.status === 'error' ||
    allShardsFailed;
  const rawBaseHits = dense?.hits ?? [];

  let finalDocs: MergedDeltaRingDoc<TitlesShardHit>[];
  let deltaRingDiag: DeltaRingDiagnostics | undefined;

  if (deps.loadRevocationState) {
    const baseDocs: DeltaRingDoc<TitlesShardHit>[] = rawBaseHits.map((hit) => ({
      docId: String(hit.docId),
      nodeId: hit.docId,
      score: hit.score,
      visibility_rank: deps.resolveVisibilityRank ? deps.resolveVisibilityRank(hit.docId) : 0,
      payload: hit,
    }));
    try {
      const merged = await mergeDeltaRing(
        baseDocs,
        {
          loadRevocationState: deps.loadRevocationState,
          loadHotTip: deps.loadHotTip,
          now: deps.now,
        },
        {
          limit: topK,
          ...(input.maxTipAgeMs !== undefined ? { maxTipAgeMs: input.maxTipAgeMs } : {}),
          signal: input.signal,
        },
      );
      finalDocs = merged.docs;
      deltaRingDiag = merged.diagnostics;
    } catch (err) {
      if (err instanceof RevocationStateUnavailableError) {
        return {
          kind: 'error',
          status: 503,
          code: 'revocation_unavailable',
          message: err.message,
        };
      }
      throw err;
    }
  } else {
    finalDocs = rawBaseHits.slice(0, topK).map((hit) => ({
      docId: String(hit.docId),
      nodeId: hit.docId,
      score: hit.score,
      visibility_rank: 0,
      payload: hit,
      source: 'base' as const,
    }));
  }

  const degraded =
    degradedShards.length > 0 ||
    allShardsFailed ||
    denseUnavailable ||
    Boolean(deltaRingDiag?.hotTipDegraded) ||
    !discovered.complete;

  return {
    kind: 'hybrid',
    hits: finalDocs,
    lexical: wave0.lexical,
    releaseDigest: dense?.releaseDigest ?? input.releaseDigest,
    degraded,
    shortCircuited: false,
    shardsContacted,
    shardsSucceeded,
    degradedShards,
    allShardsFailed,
    denseUnavailable,
    vectorSource: wave0.vectorSource,
    wave0: wave0.diagnostics,
    ...(deltaRingDiag !== undefined ? { deltaRing: deltaRingDiag } : {}),
  };
}

export type DenseShardScorerInput = {
  vector: readonly number[] | Float32Array;
  topK: number;
  releaseDigest?: string;
};

export type DenseShardScorerResult = {
  hits: Array<{ docId: number; score: number; visibility_rank: number }>;
  shardsContacted: number;
  shardsSucceeded: number;
  degraded: boolean;
  allShardsFailed: boolean;
  denseUnavailable: boolean;
  releaseDigest?: string;
};

/**
 * Builds the `denseShardScorer` DI callback consumed by `fast-search`'s
 * `searchTitleSemanticPlane` so all `all-titles` queries keep full lexical+dense RRF,
 * `cards.fstx` hydration, AST/citation rules, `collapseGroups`, and filters while replacing
 * R2 `clusters_00.bin` Range GETs with parallel `TITLES_SHARD_0..15` Worker RPCs.
 */
export function createTitlesDenseShardScorer(
  env: TitlesShardEnvMap,
  deps: Pick<TitlesCoordinatorDeps, 'loadRevocationState' | 'loadHotTip' | 'now'> = {},
): ((input: DenseShardScorerInput) => Promise<DenseShardScorerResult>) | undefined {
  const discovered = discoverTitlesShardBindings(env);
  if (discovered.bindings.length === 0) return undefined;
  const timeoutMs = resolveTitlesShardTimeoutMs(env.TITLES_SHARD_TIMEOUT_MS, undefined);

  return async ({ vector, topK, releaseDigest }: DenseShardScorerInput) => {
    const safeTopK =
      Number.isSafeInteger(topK) && topK >= 1
        ? Math.min(MAX_TITLES_SHARD_TOP_K, topK)
        : DEFAULT_TITLES_SHARD_TOP_K;
    const expectedReleaseDigest =
      typeof releaseDigest === 'string' && RELEASE_DIGEST_RE.test(releaseDigest)
        ? releaseDigest
        : undefined;
    const controller = new AbortController();
    const fanout = await fanoutTitlesShards({
      bindings: discovered.bindings,
      vector,
      querySpace: 'raw',
      topK: safeTopK,
      ...(expectedReleaseDigest ? { expectedReleaseDigest } : {}),
      timeoutMs,
      signal: controller.signal,
    });
    const allShardsFailed = fanout.shardsContacted > 0 && fanout.shardsSucceeded === 0;
    const rawHits = fanout.hits;
    let finalHits: Array<{ docId: number; score: number; visibility_rank: number }>;
    let hotTipDegraded = false;
    if (deps.loadRevocationState) {
      const baseDocs: DeltaRingDoc<TitlesShardHit>[] = rawHits.map((hit) => ({
        docId: String(hit.docId),
        nodeId: hit.docId,
        score: hit.score,
        visibility_rank: 0,
        payload: hit,
      }));
      try {
        const merged = await mergeDeltaRing(
          baseDocs,
          {
            loadRevocationState: deps.loadRevocationState,
            ...(deps.loadHotTip ? { loadHotTip: deps.loadHotTip } : {}),
            ...(deps.now ? { now: deps.now } : {}),
          },
          { limit: safeTopK },
        );
        hotTipDegraded = merged.diagnostics.hotTipDegraded;
        finalHits = merged.docs
          .filter((d) => typeof d.nodeId === 'number' && Number.isSafeInteger(d.nodeId))
          .map((d) => ({ docId: d.nodeId!, score: d.score, visibility_rank: d.visibility_rank }));
      } catch (err) {
        if (err instanceof RevocationStateUnavailableError) {
          throw Object.assign(new Error(err.message), {
            status: 503,
            code: 'revocation_unavailable',
          });
        }
        throw err;
      }
    } else {
      finalHits = rawHits.slice(0, safeTopK).map((hit) => ({
        docId: hit.docId,
        score: hit.score,
        visibility_rank: 0,
      }));
    }
    const degraded =
      fanout.degradedShards.length > 0 || allShardsFailed || hotTipDegraded || !discovered.complete;
    return {
      hits: finalHits,
      shardsContacted: fanout.shardsContacted,
      shardsSucceeded: fanout.shardsSucceeded,
      degraded,
      allShardsFailed,
      denseUnavailable: allShardsFailed,
      ...(fanout.releaseDigest ? { releaseDigest: fanout.releaseDigest } : {}),
    };
  };
}

function combineCallerAndWave0Signal(
  caller: AbortSignal,
  wave: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  if (caller.aborted) {
    controller.abort(caller.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (wave.aborted) {
    controller.abort(wave.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onCaller = () => controller.abort(caller.reason);
  const onWave = () => controller.abort(wave.reason);
  caller.addEventListener('abort', onCaller, { once: true });
  wave.addEventListener('abort', onWave, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      caller.removeEventListener('abort', onCaller);
      wave.removeEventListener('abort', onWave);
    },
  };
}
