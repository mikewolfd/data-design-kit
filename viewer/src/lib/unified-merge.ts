/**
 * Unified cross-catalog ranking, duplicate suppression, repeated-title damping, and soft anti-crowding merge.
 *
 * Dependency tier: browser- and Worker-safe pure TypeScript (zero Node or server imports).
 */

export type CrossCatalogGroup<T = unknown> = {
  catalogId?: string;
  results: readonly T[];
  exactMatch?: boolean;
  degraded?: boolean;
};

export type UnifiedMergeResult<T = unknown> = {
  results: T[];
  exactCount: number;
  deduplicatedCount: number;
};

/** Calibrated scores live in `[0, ~3]`; catalogs whose max score exceeds this are mapped as raw BM25 when mixed. */
const RAW_BM25_THRESHOLD = 4.0;
const RAW_BM25_K = 12.0;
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
  dataset: string;
  normalizedTitle: string;
  canonicalKey: string | undefined;
  rawScore: number | undefined;
  degraded: boolean;
  richness: number;
  exact: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function stableKeyValue(value: unknown): unknown {
  if (typeof value === 'string') return value.trim().toLowerCase();
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(stableKeyValue);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareText)) {
      out[key] = stableKeyValue(value[key]);
    }
    return out;
  }
  return String(value);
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

/** Canonical `(dataset, primaryKey)` identity for deduplicating mirrored rows across catalogs. */
export function canonicalRecordIdentity(item: unknown): string | undefined {
  if (!isRecord(item) || !isRecord(item.locator)) return undefined;
  const dataset =
    typeof item.locator.dataset === 'string' ? item.locator.dataset.trim().toLowerCase() : '';
  const pk = item.locator.primaryKey;
  if (!dataset || !isRecord(pk)) return undefined;
  const keys = Object.keys(pk).sort(compareText);
  if (keys.length === 0) return undefined;
  const entries = keys.map((key) => [key.trim().toLowerCase(), stableKeyValue(pk[key])]);
  return JSON.stringify([dataset, entries]);
}

/** Smoothly compresses raw BM25 scores into `[0, 1)` without changing ordering. */
export function normalizeCrossCatalogScore(score: number, isRawBm25: boolean): number {
  if (!isRawBm25) return score;
  if (score <= 0) return 0;
  return score / (score + RAW_BM25_K);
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
  return {
    item,
    sourceIndex,
    itemIndex,
    catalogId,
    dataset,
    normalizedTitle: normalizeTitleKey(title),
    canonicalKey: canonicalRecordIdentity(item),
    rawScore: finiteScore(item),
    degraded: Boolean(group.degraded),
    richness: itemRichness(item),
    exact,
  };
}

function isBetterDuplicate<T>(
  challenger: Candidate<T>,
  challengerScore: number | undefined,
  incumbent: Candidate<T>,
  incumbentScore: number | undefined,
): boolean {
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
  blockedKeys?: ReadonlySet<string>,
): { kept: Candidate<T>[]; dropped: number } {
  const kept: Candidate<T>[] = [];
  const winnerIndexByKey = new Map<string, number>();
  let dropped = 0;
  for (const candidate of candidates) {
    const key = candidate.canonicalKey;
    if (!key) {
      kept.push(candidate);
      continue;
    }
    if (blockedKeys?.has(key)) {
      dropped += 1;
      continue;
    }
    const existingIdx = winnerIndexByKey.get(key);
    if (existingIdx === undefined) {
      winnerIndexByKey.set(key, kept.length);
      kept.push(candidate);
      continue;
    }
    dropped += 1;
    const incumbent = kept[existingIdx]!;
    if (isBetterDuplicate(candidate, baseScoreOf(candidate), incumbent, baseScoreOf(incumbent))) {
      kept[existingIdx] = candidate;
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
 * 2. Deduplicates mirrored `(dataset, primaryKey)` records, keeping the best representative.
 * 3. Smoothly normalizes raw BM25 (`> 4.0`) via `raw / (raw + 12)` only when mixed with calibrated catalogs.
 * 4. Damps repeated `(catalogId, dataset, normalizedTitle)` records (`1.0 / 0.60 / 0.40 / 0.28`).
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
  const maxByCatalog = new Map<string, number>();
  let anyScored = false;
  for (const c of allCandidates) {
    if (c.rawScore === undefined) continue;
    anyScored = true;
    const prev = maxByCatalog.get(c.catalogId);
    if (prev === undefined || c.rawScore > prev) maxByCatalog.set(c.catalogId, c.rawScore);
  }

  let hasRaw = false;
  let hasCalibrated = false;
  const isRawByCatalog = new Map<string, boolean>();
  for (const [catalogId, maxScore] of maxByCatalog) {
    const isRaw = maxScore > RAW_BM25_THRESHOLD;
    isRawByCatalog.set(catalogId, isRaw);
    if (isRaw) hasRaw = true;
    else hasCalibrated = true;
  }
  const mixScales = hasRaw && hasCalibrated;

  const rawNormalized = (c: Candidate<T>): number | undefined =>
    c.rawScore === undefined
      ? undefined
      : normalizeCrossCatalogScore(
          c.rawScore,
          mixScales && isRawByCatalog.get(c.catalogId) === true,
        );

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
  const pinnedKeys = new Set<string>();
  for (const c of dedupExact.kept) {
    if (c.canonicalKey) pinnedKeys.add(c.canonicalKey);
  }
  const dedupBody = deduplicateByIdentity(bodyCandidates, baseScoreOf, pinnedKeys);
  const deduplicatedCount = dedupExact.dropped + dedupBody.dropped;

  const orderedExact = anyScored
    ? [...dedupExact.kept].sort(
        (a, b) =>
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
