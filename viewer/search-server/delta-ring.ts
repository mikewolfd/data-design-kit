/**
 * Pure, DI-injected Tier-C Live Freshness & 0-Day Revocation Ring.
 * Merges `< 5 s` D1/KV hot tip documents with base shard hits and enforces
 * fail-closed filtering for `statutory_takedown`, `revokedNodes`, and
 * `visibility_rank !== 0`.
 *
 * Dependency tier: Worker / Web-standard runtime only (zero Node or third-party imports).
 */

export const DEFAULT_MAX_TIP_AGE_MS = 5_000;
export const DEFAULT_MAX_FUTURE_SKEW_MS = 2_000;

export type DeltaRingDoc<TPayload = unknown> = {
  docId: string;
  nodeId?: number;
  score: number;
  /** Strictly `0` is public/visible; missing, non-numeric, or non-zero fails closed. */
  visibility_rank: number;
  statutory_takedown?: boolean;
  revoked?: boolean;
  /** Monotonic document revision when supplied by base shard / D1 tip. */
  version?: number;
  /** Unix epoch milliseconds of last write / hot-tip insertion. */
  updatedAtMs?: number;
  payload?: TPayload;
};

export type MergedDeltaRingDoc<TPayload = unknown> = DeltaRingDoc<TPayload> & {
  source: 'base' | 'hot_tip';
};

export type RevocationSnapshot = {
  /** 0-day statutory takedown document IDs (always override base and hot tip). */
  statutoryTakedowns?: Iterable<string>;
  /** Revoked document IDs (always override base and hot tip). */
  revokedDocIds?: Iterable<string>;
  /** Revoked dense graph node IDs (matches `doc.nodeId`; always override base and hot tip). */
  revokedNodes?: Iterable<number>;
  /** Optional monotonic revocation epoch/version identifier. */
  epoch?: number | string;
};

export class RevocationStateUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RevocationStateUnavailableError';
  }
}

export type DeltaRingDeps<TPayload = unknown> = {
  /** Mandatory fail-closed revocation loader; throws `RevocationStateUnavailableError` on failure. */
  loadRevocationState: (ctx: { signal?: AbortSignal }) => Promise<RevocationSnapshot>;
  /** Optional D1/KV hot tip loader carrying `< 5 s` recent updates and tombstones. */
  loadHotTip?: (ctx: { signal?: AbortSignal }) => Promise<readonly DeltaRingDoc<TPayload>[]>;
  /** Optional clock override for deterministic unit tests (defaults to `Date.now`). */
  now?: () => number;
};

export type DeltaRingOptions = {
  maxTipAgeMs?: number;
  maxFutureSkewMs?: number;
  limit?: number;
  /** When `true`, hot tip read errors throw instead of degrading to base + revocation only. */
  requireHotTip?: boolean;
  signal?: AbortSignal;
};

export type DeltaRingDiagnostics = {
  nowMs: number;
  baseCount: number;
  tipCount: number;
  mergedCount: number;
  droppedByRevocation: number;
  droppedByVisibility: number;
  droppedByInvalid: number;
  droppedByTipTombstone: number;
  droppedByStaleTip: number;
  hotTipDegraded: boolean;
  hotTipError?: string;
  hotTipMaxAgeMs: number | null;
  revocationEpoch?: number | string;
};

export type DeltaRingResult<TPayload = unknown> = {
  docs: MergedDeltaRingDoc<TPayload>[];
  diagnostics: DeltaRingDiagnostics;
};

type CompiledRevocation = {
  statutoryTakedowns: Set<string>;
  revokedDocIds: Set<string>;
  revokedNodes: Set<number>;
  epoch?: number | string;
};

function isValidDocId(docId: unknown): docId is string {
  return typeof docId === 'string' && docId.length > 0 && docId.trim() === docId;
}

function isValidNodeId(nodeId: unknown): nodeId is number {
  return typeof nodeId === 'number' && Number.isSafeInteger(nodeId) && nodeId >= 0;
}

function isVisibleZeroRank(rank: unknown): rank is 0 {
  return typeof rank === 'number' && Number.isInteger(rank) && rank === 0;
}

function isFiniteTimestamp(ts: unknown): ts is number {
  return typeof ts === 'number' && Number.isFinite(ts) && ts >= 0;
}

function assertNonStringIterable(field: unknown, label: string): Iterable<unknown> {
  if (
    field === null ||
    typeof field === 'string' ||
    typeof field !== 'object' ||
    typeof (field as Iterable<unknown>)[Symbol.iterator] !== 'function'
  ) {
    throw new RevocationStateUnavailableError(`${label} must be a non-string iterable`);
  }
  return field as Iterable<unknown>;
}

function compileRevocationSnapshot(raw: unknown): CompiledRevocation {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RevocationStateUnavailableError('Revocation snapshot must be a non-null object');
  }
  const snap = raw as RevocationSnapshot;
  const statutoryTakedowns = new Set<string>();
  const revokedDocIds = new Set<string>();
  const revokedNodes = new Set<number>();

  if (snap.statutoryTakedowns !== undefined) {
    for (const id of assertNonStringIterable(snap.statutoryTakedowns, 'statutoryTakedowns')) {
      if (!isValidDocId(id)) {
        throw new RevocationStateUnavailableError('statutoryTakedowns contains invalid docId');
      }
      statutoryTakedowns.add(id);
    }
  }

  if (snap.revokedDocIds !== undefined) {
    for (const id of assertNonStringIterable(snap.revokedDocIds, 'revokedDocIds')) {
      if (!isValidDocId(id)) {
        throw new RevocationStateUnavailableError('revokedDocIds contains invalid docId');
      }
      revokedDocIds.add(id);
    }
  }

  if (snap.revokedNodes !== undefined) {
    for (const nodeId of assertNonStringIterable(snap.revokedNodes, 'revokedNodes')) {
      if (!isValidNodeId(nodeId)) {
        throw new RevocationStateUnavailableError('revokedNodes contains invalid nodeId');
      }
      revokedNodes.add(nodeId);
    }
  }

  return { statutoryTakedowns, revokedDocIds, revokedNodes, epoch: snap.epoch };
}

function validateOptions(options: DeltaRingOptions): {
  maxTipAgeMs: number;
  maxFutureSkewMs: number;
  limit: number | undefined;
  requireHotTip: boolean;
} {
  const maxTipAgeMs = options.maxTipAgeMs ?? DEFAULT_MAX_TIP_AGE_MS;
  if (typeof maxTipAgeMs !== 'number' || !Number.isFinite(maxTipAgeMs) || maxTipAgeMs <= 0) {
    throw new RangeError(`maxTipAgeMs must be a positive finite number, got ${String(maxTipAgeMs)}`);
  }
  const maxFutureSkewMs = options.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS;
  if (
    typeof maxFutureSkewMs !== 'number' ||
    !Number.isFinite(maxFutureSkewMs) ||
    maxFutureSkewMs < 0
  ) {
    throw new RangeError(
      `maxFutureSkewMs must be a non-negative finite number, got ${String(maxFutureSkewMs)}`,
    );
  }
  const limit = options.limit;
  if (
    limit !== undefined &&
    (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
  ) {
    throw new RangeError(`limit must be a positive safe integer, got ${String(limit)}`);
  }
  return {
    maxTipAgeMs,
    maxFutureSkewMs,
    limit,
    requireHotTip: options.requireHotTip ?? false,
  };
}

function checkRevocationAndVisibility(
  doc: DeltaRingDoc<unknown>,
  revocation: CompiledRevocation,
): 'ok' | 'invalid' | 'revocation' | 'visibility' {
  if (!doc || typeof doc !== 'object') return 'invalid';
  // Check revocation and visibility flags BEFORE numeric/score validation so malformed
  // fields (e.g. NaN score) cannot mask a takedown/revocation signal.
  if (doc.statutory_takedown !== undefined && doc.statutory_takedown !== false) {
    return 'revocation';
  }
  if (doc.revoked !== undefined && doc.revoked !== false) {
    return 'revocation';
  }
  if (isValidDocId(doc.docId)) {
    if (revocation.statutoryTakedowns.has(doc.docId)) return 'revocation';
    if (revocation.revokedDocIds.has(doc.docId)) return 'revocation';
  }
  if (isValidNodeId(doc.nodeId) && revocation.revokedNodes.has(doc.nodeId)) {
    return 'revocation';
  }
  if (!isVisibleZeroRank(doc.visibility_rank)) return 'visibility';
  if (!isValidDocId(doc.docId)) return 'invalid';
  if (typeof doc.score !== 'number' || !Number.isFinite(doc.score)) return 'invalid';
  if (doc.nodeId !== undefined && !isValidNodeId(doc.nodeId)) return 'invalid';
  if (doc.updatedAtMs !== undefined && !isFiniteTimestamp(doc.updatedAtMs)) return 'invalid';
  if (
    doc.version !== undefined &&
    (typeof doc.version !== 'number' || !Number.isSafeInteger(doc.version))
  ) {
    return 'invalid';
  }
  return 'ok';
}

function compareDocs(a: MergedDeltaRingDoc<unknown>, b: MergedDeltaRingDoc<unknown>): number {
  if (b.score !== a.score) return b.score - a.score;
  const aTs = a.updatedAtMs ?? -1;
  const bTs = b.updatedAtMs ?? -1;
  if (bTs !== aTs) return bTs - aTs;
  if (a.docId < b.docId) return -1;
  if (a.docId > b.docId) return 1;
  return 0;
}

function isTipPreferredOverBase(
  tip: DeltaRingDoc<unknown>,
  base: DeltaRingDoc<unknown>,
): boolean {
  if (tip.version !== undefined && base.version !== undefined) {
    return tip.version >= base.version;
  }
  if (tip.updatedAtMs !== undefined && base.updatedAtMs !== undefined) {
    return tip.updatedAtMs >= base.updatedAtMs;
  }
  return true;
}

/**
 * Merges base shard results with `< 5 s` D1/KV hot tip documents under strict
 * fail-closed `statutory_takedown`, `revokedNodes`, and `visibility_rank === 0` enforcement.
 */
export async function mergeDeltaRing<TPayload = unknown>(
  baseDocs: readonly DeltaRingDoc<TPayload>[],
  deps: DeltaRingDeps<TPayload>,
  options: DeltaRingOptions = {},
): Promise<DeltaRingResult<TPayload>> {
  const cfg = validateOptions(options);
  const now = deps.now ?? Date.now;
  const nowMs = now();

  // Always load revocation state fail-closed. Load hot tip concurrently.
  const revPromise = Promise.resolve().then(() =>
    deps.loadRevocationState({ signal: options.signal }),
  );
  const tipPromise = deps.loadHotTip
    ? Promise.resolve().then(() => deps.loadHotTip!({ signal: options.signal }))
    : Promise.resolve([] as readonly DeltaRingDoc<TPayload>[]);

  const [revSettled, tipSettled] = await Promise.allSettled([revPromise, tipPromise]);

  if (revSettled.status === 'rejected') {
    throw new RevocationStateUnavailableError('Failed to load revocation state', {
      cause: revSettled.reason,
    });
  }
  const revocation = compileRevocationSnapshot(revSettled.value);

  let tipDocs: readonly DeltaRingDoc<TPayload>[] = [];
  let hotTipDegraded = false;
  let hotTipError: string | undefined;
  if (tipSettled.status === 'rejected') {
    if (cfg.requireHotTip) {
      throw tipSettled.reason;
    }
    hotTipDegraded = true;
    hotTipError =
      tipSettled.reason instanceof Error ? tipSettled.reason.message : String(tipSettled.reason);
  } else {
    if (!Array.isArray(tipSettled.value)) {
      if (cfg.requireHotTip) {
        throw new TypeError('loadHotTip must return an array');
      }
      hotTipDegraded = true;
      hotTipError = 'loadHotTip returned non-array value';
    } else {
      tipDocs = tipSettled.value;
    }
  }

  const diagnostics: DeltaRingDiagnostics = {
    nowMs,
    baseCount: baseDocs.length,
    tipCount: tipDocs.length,
    mergedCount: 0,
    droppedByRevocation: 0,
    droppedByVisibility: 0,
    droppedByInvalid: 0,
    droppedByTipTombstone: 0,
    droppedByStaleTip: 0,
    hotTipDegraded,
    ...(hotTipError !== undefined ? { hotTipError } : {}),
    hotTipMaxAgeMs: null,
    ...(revocation.epoch !== undefined ? { revocationEpoch: revocation.epoch } : {}),
  };

  // Tombstone pre-pass across BOTH hot tip and base so a revocation/non-zero visibility
  // signal on either copy poisons that docId and nodeId against revival/node-swap bypass.
  const poisonedDocIds = new Set<string>();
  const poisonedNodeIds = new Set<number>();
  const registerPoison = (doc: DeltaRingDoc<unknown>) => {
    if (!doc || typeof doc !== 'object') return;
    if (isValidDocId(doc.docId)) poisonedDocIds.add(doc.docId);
    if (isValidNodeId(doc.nodeId)) poisonedNodeIds.add(doc.nodeId);
  };

  const validTipById = new Map<string, MergedDeltaRingDoc<TPayload>>();
  let maxTipAgeObserved: number | null = null;

  for (const doc of tipDocs) {
    const verdict = checkRevocationAndVisibility(doc, revocation);
    if (verdict === 'revocation') {
      diagnostics.droppedByRevocation += 1;
      diagnostics.droppedByTipTombstone += 1;
      registerPoison(doc);
      continue;
    }
    if (verdict === 'visibility') {
      diagnostics.droppedByVisibility += 1;
      diagnostics.droppedByTipTombstone += 1;
      registerPoison(doc);
      continue;
    }
    if (verdict === 'invalid') {
      diagnostics.droppedByInvalid += 1;
      registerPoison(doc);
      continue;
    }
    if (doc.updatedAtMs !== undefined) {
      const ageMs = nowMs - doc.updatedAtMs;
      if (ageMs > cfg.maxTipAgeMs || ageMs < -cfg.maxFutureSkewMs) {
        diagnostics.droppedByStaleTip += 1;
        continue;
      }
      if (ageMs >= 0 && (maxTipAgeObserved === null || ageMs > maxTipAgeObserved)) {
        maxTipAgeObserved = ageMs;
      }
    }
    const existing = validTipById.get(doc.docId);
    if (!existing || isTipPreferredOverBase(doc, existing)) {
      validTipById.set(doc.docId, { ...doc, source: 'hot_tip' });
    }
  }
  diagnostics.hotTipMaxAgeMs = maxTipAgeObserved;

  // Also scan baseDocs for explicit inline revocations / non-zero visibility so a stale
  // base copy flagged restricted cannot be resurrected by an older hot-tip entry.
  const mergedById = new Map<string, MergedDeltaRingDoc<TPayload>>();
  for (const doc of baseDocs) {
    const verdict = checkRevocationAndVisibility(doc, revocation);
    if (verdict === 'revocation') {
      diagnostics.droppedByRevocation += 1;
      registerPoison(doc);
      continue;
    }
    if (verdict === 'visibility') {
      diagnostics.droppedByVisibility += 1;
      registerPoison(doc);
      continue;
    }
    if (verdict === 'invalid') {
      diagnostics.droppedByInvalid += 1;
      registerPoison(doc);
      continue;
    }
    if (
      poisonedDocIds.has(doc.docId) ||
      (doc.nodeId !== undefined && poisonedNodeIds.has(doc.nodeId))
    ) {
      diagnostics.droppedByTipTombstone += 1;
      continue;
    }
    const existing = mergedById.get(doc.docId);
    if (!existing || isTipPreferredOverBase(doc, existing)) {
      mergedById.set(doc.docId, { ...doc, source: 'base' });
    }
  }

  for (const [docId, tipDoc] of validTipById.entries()) {
    if (
      poisonedDocIds.has(docId) ||
      (tipDoc.nodeId !== undefined && poisonedNodeIds.has(tipDoc.nodeId))
    ) {
      // Remove any base doc sharing a poisoned node/docId as well.
      mergedById.delete(docId);
      diagnostics.droppedByTipTombstone += 1;
      continue;
    }
    const baseDoc = mergedById.get(docId);
    if (!baseDoc || isTipPreferredOverBase(tipDoc, baseDoc)) {
      mergedById.set(docId, tipDoc);
    }
  }

  // Final defense-in-depth invariant pass: no poisoned, revoked, or visibility_rank !== 0
  // record can ever survive into output.
  const docs: MergedDeltaRingDoc<TPayload>[] = [];
  for (const doc of mergedById.values()) {
    if (
      checkRevocationAndVisibility(doc, revocation) !== 'ok' ||
      poisonedDocIds.has(doc.docId) ||
      (doc.nodeId !== undefined && poisonedNodeIds.has(doc.nodeId))
    ) {
      diagnostics.droppedByRevocation += 1;
      continue;
    }
    docs.push(doc);
  }

  docs.sort(compareDocs);
  const finalDocs = cfg.limit !== undefined ? docs.slice(0, cfg.limit) : docs;
  diagnostics.mergedCount = finalDocs.length;

  return { docs: finalDocs, diagnostics };
}
