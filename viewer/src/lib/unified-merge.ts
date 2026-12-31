/**
 * Unified cross-catalog ranking, duplicate suppression, repeated-title damping, and soft anti-crowding merge.
 *
 * Dependency tier: browser- and Worker-safe pure TypeScript (zero Node or server imports).
 */

import { isCalibratedRank, type CalibratedRank } from './search-rank';

export type ScoreScale = 'calibrated' | 'raw_bm25';

export type CrossCatalogGroup<T = unknown> = {
  catalogId?: string;
  results: readonly T[];
  exactMatch?: boolean;
  degraded?: boolean;
  /** Optional explicit score scale when the caller knows whether the group uses calibrated or raw BM25 scores. */
  scoreScale?: ScoreScale;
};

export type UnifiedMergeResult<T = unknown> = {
  results: T[];
  exactCount: number;
  deduplicatedCount: number;
};

/** Calibrated body scores stay within `[0, ~3.5]`; untagged body max above `4.0` triggers raw-BM25 handling. */
const RAW_BM25_HEURISTIC_THRESHOLD = 4.0;
const UNTAGGED_SHOULDER = 2.5;
const RAW_BM25_K = 12.0;
const RAW_TO_CALIBRATED_SCALE = 1.5;
const MAX_CALIBRATED_SCORE = 3.5;
const UNSCORED_FALLBACK_CAP = 0.25;
/** Occurrence-indexed damping within `(catalogId, dataset, normalizedTitle)` groups. */
const TITLE_DAMPING = [1.0, 0.6, 0.4, 0.28] as const;
/** Gentle per-catalog decay applied only when multiple catalogs return non-exact hits. */
const PER_CATALOG_DECAY = 0.06;

type Candidate<T> = {
  item: T;
  sourceIndex: number;
  itemIndex: number;
  catalogId: string;
  scaleKey: string;
  scoreScale: ScoreScale | undefined;
  dataset: string;
  normalizedTitle: string;
  urnKey: string | undefined;
  localKey: string | undefined;
  canonicalKey: string | undefined;
  rank?: CalibratedRank;
  rawScore: number | undefined;
  degraded: boolean;
  richness: number;
  exact: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const normalizeDatasetAlias = (value: string): string =>
  value.trim().toLowerCase().replace(/[-_]+/g, '_');

const normalizePkKey = (key: string): string => key.trim().toLowerCase();

function stableKeyValue(value: unknown): unknown {
  if (typeof value === 'string') return value.trim().toLowerCase();
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : { $nonFinite: String(value) };
  }
  if (typeof value === 'boolean' || value === null) return value;
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (Array.isArray(value)) return value.map(stableKeyValue);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    const entries = Object.keys(value)
      .map((rawKey) => ({ rawKey, normKey: normalizePkKey(rawKey) }))
      .sort((a, b) => compareText(a.normKey, b.normKey) || compareText(a.rawKey, b.rawKey));
    for (const { rawKey, normKey } of entries) {
      out[normKey] = stableKeyValue(value[rawKey]);
    }
    return out;
  }
  return String(value);
}

function canonicalPrimaryKey(pk: unknown): string | undefined {
  if (!isRecord(pk)) return undefined;
  const rawKeys = Object.keys(pk);
  if (rawKeys.length === 0) return undefined;
  const entries = rawKeys
    .map((rawKey) => ({
      rawKey,
      normKey: normalizePkKey(rawKey),
      val: stableKeyValue(pk[rawKey]),
    }))
    .sort((a, b) => compareText(a.normKey, b.normKey) || compareText(a.rawKey, b.rawKey))
    .map(({ normKey, val }) => [normKey, val]);
  return JSON.stringify(entries);
}

/** Lowercases text, strips combining accents, and collapses punctuation and whitespace. */
export function normalizeTitleKey(title: unknown): string {
  if (typeof title !== 'string') return '';
  return title
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function identityKeys(
  item: unknown,
  fallbackCatalogId?: string,
): { urnKey: string | undefined; localKey: string | undefined } {
  if (!isRecord(item) || !isRecord(item.locator)) {
    return { urnKey: undefined, localKey: undefined };
  }
  const pk = canonicalPrimaryKey(item.locator.primaryKey);
  if (!pk) return { urnKey: undefined, localKey: undefined };
  const datasetId =
    typeof item.locator.datasetId === 'string' ? item.locator.datasetId.trim().toLowerCase() : '';
  const urnKey = datasetId ? JSON.stringify(['urn', datasetId, pk]) : undefined;
  const rawCatalogId =
    typeof item.locator.catalogId === 'string' && item.locator.catalogId.trim()
      ? item.locator.catalogId.trim()
      : fallbackCatalogId?.trim();
  const rawDataset =
    typeof item.locator.dataset === 'string' ? normalizeDatasetAlias(item.locator.dataset) : '';
  const localKey =
    rawCatalogId && rawDataset
      ? JSON.stringify(['local', rawCatalogId.toLowerCase(), rawDataset, pk])
      : undefined;
  return { urnKey, localKey };
}

/**
 * Canonical record identity used for duplicate suppression.
 * Cross-catalog deduplication requires a shared non-empty `locator.datasetId` URN;
 * when `datasetId` is absent, identity is scoped to `(catalogId, normalizedDataset, canonicalPrimaryKey)`
 * so distinct catalogs sharing generic aliases never collide.
 */
export function canonicalRecordIdentity(
  item: unknown,
  fallbackCatalogId?: string,
): string | undefined {
  const { urnKey, localKey } = identityKeys(item, fallbackCatalogId);
  return urnKey ?? localKey;
}

/** Smoothly maps raw BM25 scores into `[0, 1.5)` while clamping invalid/negative inputs to `>= 0`. */
export function normalizeCrossCatalogScore(score: number, isRawBm25: boolean): number {
  if (typeof score !== 'number' || Number.isNaN(score)) return 0;
  if (score === Number.NEGATIVE_INFINITY || score <= 0) return 0;
  if (score === Number.POSITIVE_INFINITY) {
    return isRawBm25 ? RAW_TO_CALIBRATED_SCALE : MAX_CALIBRATED_SCORE;
  }
  if (!isRawBm25) return score;
  return (RAW_TO_CALIBRATED_SCALE * score) / (score + RAW_BM25_K);
}

/**
 * Continuous strictly-monotonic shoulder curve for untagged multi-catalog merges when at least one
 * catalog exceeds the raw-BM25 threshold (`> 4.0`) and no group declares `scoreScale: 'calibrated'`.
 * Leaves `[0, 2.5]` unchanged and smoothly compresses `(2.5, ∞)` into `(2.5, 4.0)` with zero cliff
 * and zero inversion (e.g. `25.0 -> 3.48 > 3.8 -> 2.65 > 2.9 -> 2.55 > 0.7`).
 */
function compressUntaggedScore(score: number): number {
  const clamped = normalizeCrossCatalogScore(score, false);
  if (clamped <= UNTAGGED_SHOULDER) return clamped;
  const excess = clamped - UNTAGGED_SHOULDER;
  return UNTAGGED_SHOULDER + (RAW_TO_CALIBRATED_SCALE * excess) / (excess + RAW_BM25_K);
}

function itemRichness(item: unknown): number {
  if (!isRecord(item)) return 0;
  let count = 0;
  if (typeof item.title === 'string' && item.title.trim()) count += 1;
  if (typeof item.publication_date === 'string' && item.publication_date.trim()) count += 1;
  if (typeof item.source_url === 'string' && item.source_url.trim()) count += 1;
  if (isRecord(item.snippet) && typeof item.snippet.text === 'string' && item.snippet.text.trim()) {
    count += 1;
  }
  if (isRecord(item.metadata)) count += Object.keys(item.metadata).length;
  if (isRecord(item.facets)) count += Object.keys(item.facets).length;
  return count;
}

function finiteScore(item: unknown): number | undefined {
  if (!isRecord(item)) return undefined;
  return typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : undefined;
}

function locatorField(item: unknown, field: 'catalogId' | 'dataset'): string | undefined {
  if (!isRecord(item) || !isRecord(item.locator)) return undefined;
  const value = item.locator[field];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function makeCandidate<T>(
  item: T,
  sourceIndex: number,
  itemIndex: number,
  group: CrossCatalogGroup<T>,
  exact: boolean,
): Candidate<T> {
  const catalogId = locatorField(item, 'catalogId') ?? group.catalogId ?? `source:${sourceIndex}`;
  const dataset = (locatorField(item, 'dataset') ?? '').toLowerCase();
  const title = isRecord(item) ? item.title : undefined;
  const { urnKey, localKey } = identityKeys(item, catalogId);
  return {
    item,
    sourceIndex,
    itemIndex,
    catalogId,
    scaleKey: JSON.stringify([sourceIndex, catalogId]),
    scoreScale: group.scoreScale,
    dataset,
    normalizedTitle: normalizeTitleKey(title),
    urnKey,
    localKey,
    canonicalKey: urnKey ?? localKey,
    rank: isRecord(item) && isCalibratedRank(item.rank) ? item.rank : undefined,
    rawScore: finiteScore(item),
    degraded: Boolean(group.degraded),
    richness: itemRichness(item),
    exact,
  };
}

// The engine assigns legacy body hits to the partial/semantic tier. Use the same tier for
// every comparison (including duplicate selection) so mixed-fleet ordering stays transitive.
function compareTier<T>(a: Candidate<T>, b: Candidate<T>) {
  return (a.rank?.tier ?? (a.exact ? 0 : 3)) - (b.rank?.tier ?? (b.exact ? 0 : 3));
}

function isBetterDuplicate<T>(
  challenger: Candidate<T>,
  challengerScore: number | undefined,
  incumbent: Candidate<T>,
  incumbentScore: number | undefined,
): boolean {
  const ranked = compareTier(challenger, incumbent);
  if (ranked) return ranked < 0;
  const cHas = challengerScore !== undefined;
  const iHas = incumbentScore !== undefined;
  if (cHas !== iHas) return cHas;
  if (cHas && iHas && challengerScore !== incumbentScore) {
    return challengerScore > incumbentScore;
  }
  if (challenger.degraded !== incumbent.degraded) return !challenger.degraded;
  if (challenger.richness !== incumbent.richness) return challenger.richness > incumbent.richness;
  const catCmp = compareText(challenger.catalogId, incumbent.catalogId);
  if (catCmp !== 0) return catCmp < 0;
  const dsCmp = compareText(challenger.dataset, incumbent.dataset);
  if (dsCmp !== 0) return dsCmp < 0;
  if (challenger.sourceIndex !== incumbent.sourceIndex) {
    return challenger.sourceIndex < incumbent.sourceIndex;
  }
  return challenger.itemIndex < incumbent.itemIndex;
}

function deduplicateByIdentity<T>(
  candidates: readonly Candidate<T>[],
  baseScoreOf: (c: Candidate<T>) => number | undefined,
  blockedUrns?: ReadonlySet<string>,
  blockedLocals?: ReadonlySet<string>,
): { kept: Candidate<T>[]; dropped: number } {
  const kept: Candidate<T>[] = [];
  const winnerByUrn = new Map<string, number>();
  const winnerByLocal = new Map<string, number>();
  let dropped = 0;

  for (const candidate of candidates) {
    if (!candidate.urnKey && !candidate.localKey) {
      kept.push(candidate);
      continue;
    }
    if (
      (candidate.urnKey && blockedUrns?.has(candidate.urnKey)) ||
      (candidate.localKey && blockedLocals?.has(candidate.localKey))
    ) {
      dropped += 1;
      continue;
    }
    const existingIdx =
      (candidate.urnKey ? winnerByUrn.get(candidate.urnKey) : undefined) ??
      (candidate.localKey ? winnerByLocal.get(candidate.localKey) : undefined);
    if (existingIdx === undefined) {
      const idx = kept.length;
      kept.push(candidate);
      if (candidate.urnKey) winnerByUrn.set(candidate.urnKey, idx);
      if (candidate.localKey) winnerByLocal.set(candidate.localKey, idx);
      continue;
    }
    dropped += 1;
    const incumbent = kept[existingIdx]!;
    if (isBetterDuplicate(candidate, baseScoreOf(candidate), incumbent, baseScoreOf(incumbent))) {
      kept[existingIdx] = candidate;
      if (candidate.urnKey) winnerByUrn.set(candidate.urnKey, existingIdx);
      if (candidate.localKey) winnerByLocal.set(candidate.localKey, existingIdx);
    } else {
      if (candidate.urnKey && !winnerByUrn.has(candidate.urnKey)) {
        winnerByUrn.set(candidate.urnKey, existingIdx);
      }
      if (candidate.localKey && !winnerByLocal.has(candidate.localKey)) {
        winnerByLocal.set(candidate.localKey, existingIdx);
      }
    }
  }
  return { kept, dropped };
}

function roundRobin<T>(lists: T[][]): T[] {
  const longest = Math.max(0, ...lists.map((list) => list.length));
  const out: T[] = [];
  for (let i = 0; i < longest; i++) {
    for (const list of lists) {
      if (i < list.length) out.push(list[i]!);
    }
  }
  return out;
}

function groupTitleKey(c: Candidate<unknown>): string | undefined {
  if (!c.normalizedTitle) return undefined;
  return JSON.stringify([c.catalogId, c.dataset, c.normalizedTitle]);
}

function dampingForOccurrence(occurrence: number): number {
  return TITLE_DAMPING[Math.min(occurrence, TITLE_DAMPING.length - 1)]!;
}

/**
 * Merges multi-catalog search results without blind round-robin interleaving:
 * 1. Pins Stage-0 exact-ID matches strictly first (deduplicated by canonical record identity).
 * 2. Deduplicates shared-URN cross-catalog mirrors and same-catalog duplicates, keeping the best representative.
 * 3. Smoothly normalizes raw BM25 (`raw_bm25` or body max `> 4.0`) via `1.5 * raw / (raw + 12)` when paired with explicit scale tags, or applies a continuous monotonic shoulder curve (`> 2.5`) across all untagged groups when any exceeds `4.0`; exact pins are excluded from scale estimation.
 * 4. Within each tier, uses rank.effectiveScore when provided. Clamps invalid/negative scores to `>= 0` before damping repeated `(catalogId, dataset, normalizedTitle)` records (`1.0 / 0.60 / 0.40 / 0.28`).
 * 5. Applies gentle per-catalog decay `1 / (1 + 0.06 * rankInCatalog)` only when multiple catalogs contribute hits.
 */
export function mergeCrossCatalogResults<T = unknown>(
  groups: readonly CrossCatalogGroup<T>[],
): UnifiedMergeResult<T> {
  const exactCandidates: Candidate<T>[] = [];
  const bodyCandidates: Candidate<T>[] = [];

  for (let sourceIndex = 0; sourceIndex < groups.length; sourceIndex++) {
    const group = groups[sourceIndex]!;
    const exactCount = group.exactMatch && group.results.length > 0 ? 1 : 0;
    for (let itemIndex = 0; itemIndex < group.results.length; itemIndex++) {
      const candidate = makeCandidate(
        group.results[itemIndex]!,
        sourceIndex,
        itemIndex,
        group,
        itemIndex < exactCount,
      );
      if (candidate.exact) exactCandidates.push(candidate);
      else bodyCandidates.push(candidate);
    }
  }

  const allCandidates = [...exactCandidates, ...bodyCandidates];
  const explicitScaleByKey = new Map<string, ScoreScale | undefined>();
  const scoredKeys = new Set<string>();
  const maxBodyByKey = new Map<string, number>();
  const rankedBody = bodyCandidates.some((c) => c.rank);
  const rankedExact = exactCandidates.some((c) => c.rank);
  let anyScored = rankedBody || rankedExact;

  for (const c of allCandidates) {
    // A ranked row's top-level score may be raw. Keep it out of legacy scale detection.
    if (c.rank) continue;
    if (!explicitScaleByKey.has(c.scaleKey)) explicitScaleByKey.set(c.scaleKey, c.scoreScale);
    if (c.rawScore === undefined) continue;
    anyScored = true;
    scoredKeys.add(c.scaleKey);
    // Exclude Stage-0 exact pins from raw-BM25 heuristic detection so a pin never poisons a calibrated catalog.
    if (c.exact) continue;
    const prev = maxBodyByKey.get(c.scaleKey);
    if (prev === undefined || c.rawScore > prev) maxBodyByKey.set(c.scaleKey, c.rawScore);
  }

  let hasRaw = false;
  let hasCalibrated = false;
  let hasExplicitScale = false;
  const isRawByKey = new Map<string, boolean>();
  for (const scaleKey of scoredKeys) {
    const explicit = explicitScaleByKey.get(scaleKey);
    if (explicit !== undefined) hasExplicitScale = true;
    const isRaw =
      explicit === 'raw_bm25'
        ? true
        : explicit === 'calibrated'
          ? false
          : (maxBodyByKey.get(scaleKey) ?? 0) > RAW_BM25_HEURISTIC_THRESHOLD;
    isRawByKey.set(scaleKey, isRaw);
    if (isRaw) hasRaw = true;
    else hasCalibrated = true;
  }
  const mixExplicitOrAnchored = hasRaw && hasCalibrated && hasExplicitScale;
  const compressAllUntagged = hasRaw && !hasExplicitScale;

  const rawNormalized = (c: Candidate<T>): number | undefined => {
    if (c.rank) return c.rank.effectiveScore;
    if (c.rawScore === undefined) return undefined;
    if (c.exact ? rankedExact : rankedBody) {
      // Match score_contract.mjs upgradeLegacyScore for untagged and raw BM25 hits.
      const score = Math.max(0, c.rawScore);
      return c.scoreScale === 'calibrated' ? score : score / (score + 4);
    }
    if (mixExplicitOrAnchored) {
      return normalizeCrossCatalogScore(c.rawScore, isRawByKey.get(c.scaleKey) === true);
    }
    if (compressAllUntagged) {
      return compressUntaggedScore(c.rawScore);
    }
    return normalizeCrossCatalogScore(c.rawScore, false);
  };

  let minPositive: number | undefined;
  for (const c of allCandidates) {
    const norm = rawNormalized(c);
    if (norm !== undefined && norm > 0 && (minPositive === undefined || norm < minPositive)) {
      minPositive = norm;
    }
  }
  const unscoredFallback =
    anyScored && minPositive !== undefined ? Math.min(minPositive * 0.5, UNSCORED_FALLBACK_CAP) : 0;

  const baseScoreOf = (c: Candidate<T>): number | undefined => {
    if (!anyScored) return undefined;
    return rawNormalized(c) ?? unscoredFallback;
  };

  const dedupExact = deduplicateByIdentity(exactCandidates, baseScoreOf);
  const pinnedUrns = new Set<string>();
  const pinnedLocals = new Set<string>();
  for (const c of dedupExact.kept) {
    if (c.urnKey) pinnedUrns.add(c.urnKey);
    if (c.localKey) pinnedLocals.add(c.localKey);
  }
  const dedupBody = deduplicateByIdentity(bodyCandidates, baseScoreOf, pinnedUrns, pinnedLocals);
  const deduplicatedCount = dedupExact.dropped + dedupBody.dropped;

  const orderedExact = anyScored
    ? [...dedupExact.kept].sort(
        (a, b) =>
          compareTier(a, b) ||
          (baseScoreOf(b) ?? 0) - (baseScoreOf(a) ?? 0) ||
          compareText(a.catalogId, b.catalogId) ||
          compareText(a.dataset, b.dataset) ||
          compareText(a.canonicalKey ?? '', b.canonicalKey ?? '') ||
          a.sourceIndex - b.sourceIndex ||
          a.itemIndex - b.itemIndex,
      )
    : dedupExact.kept;

  if (!anyScored) {
    // Legacy unscored catalogs keep round-robin interleaving, while still pushing duplicate titles back.
    const byCatalog = new Map<string, Candidate<T>[]>();
    for (const c of dedupBody.kept) {
      const list = byCatalog.get(c.catalogId);
      if (list) list.push(c);
      else byCatalog.set(c.catalogId, [c]);
    }
    const perCatalogLists: T[][] = [];
    for (const list of byCatalog.values()) {
      const titleCounts = new Map<string, number>();
      const tagged = list.map((c, order) => {
        const key = groupTitleKey(c);
        const occ = key ? (titleCounts.get(key) ?? 0) : 0;
        if (key) titleCounts.set(key, occ + 1);
        return { c, occ, order };
      });
      tagged.sort((a, b) => a.occ - b.occ || a.order - b.order);
      perCatalogLists.push(tagged.map((entry) => entry.c.item));
    }
    return {
      results: [...orderedExact.map((c) => c.item), ...roundRobin(perCatalogLists)],
      exactCount: orderedExact.length,
      deduplicatedCount,
    };
  }

  type ScoredEntry = Candidate<T> & {
    baseScore: number;
    dampedScore: number;
    rankInCatalog: number;
    finalScore: number;
  };

  const titleGroups = new Map<string, ScoredEntry[]>();
  const scored: ScoredEntry[] = dedupBody.kept.map((c) => {
    const baseScore = baseScoreOf(c) ?? 0;
    const entry: ScoredEntry = {
      ...c,
      baseScore,
      dampedScore: baseScore,
      rankInCatalog: 0,
      finalScore: baseScore,
    };
    const key = groupTitleKey(c);
    if (key) {
      const group = titleGroups.get(key);
      if (group) group.push(entry);
      else titleGroups.set(key, [entry]);
    }
    return entry;
  });

  for (const group of titleGroups.values()) {
    group.sort(
      (a, b) =>
        compareTier(a, b) ||
        b.baseScore - a.baseScore ||
        a.itemIndex - b.itemIndex ||
        a.sourceIndex - b.sourceIndex ||
        compareText(a.canonicalKey ?? '', b.canonicalKey ?? ''),
    );
    for (let occ = 0; occ < group.length; occ++) {
      group[occ]!.dampedScore = group[occ]!.baseScore * dampingForOccurrence(occ);
    }
  }

  const byCatalog = new Map<string, ScoredEntry[]>();
  for (const entry of scored) {
    const list = byCatalog.get(entry.catalogId);
    if (list) list.push(entry);
    else byCatalog.set(entry.catalogId, [entry]);
  }
  const applyCatalogDecay = byCatalog.size > 1;
  for (const list of byCatalog.values()) {
    list.sort(
      (a, b) =>
        compareTier(a, b) ||
        b.dampedScore - a.dampedScore ||
        b.baseScore - a.baseScore ||
        a.sourceIndex - b.sourceIndex ||
        a.itemIndex - b.itemIndex ||
        compareText(a.canonicalKey ?? '', b.canonicalKey ?? ''),
    );
    for (let rank = 0; rank < list.length; rank++) {
      const entry = list[rank]!;
      entry.rankInCatalog = rank;
      entry.finalScore = applyCatalogDecay
        ? entry.dampedScore / (1 + PER_CATALOG_DECAY * rank)
        : entry.dampedScore;
    }
  }

  scored.sort(
    (a, b) =>
      compareTier(a, b) ||
      b.finalScore - a.finalScore ||
      b.dampedScore - a.dampedScore ||
      b.baseScore - a.baseScore ||
      a.rankInCatalog - b.rankInCatalog ||
      compareText(a.catalogId, b.catalogId) ||
      compareText(a.dataset, b.dataset) ||
      compareText(a.canonicalKey ?? '', b.canonicalKey ?? '') ||
      a.sourceIndex - b.sourceIndex ||
      a.itemIndex - b.itemIndex,
  );

  return {
    results: [...orderedExact.map((c) => c.item), ...scored.map((entry) => entry.item)],
    exactCount: orderedExact.length,
    deduplicatedCount,
  };
}
