/**
 * Bounded 1-hop graph related-items expansion for exact-ID and structured-code search queries.
 *
 * Dependency tier: Worker / Web-standard runtime only (no Node, `row-search.ts`, or third-party imports).
 */
import { isObject } from '../domain/exact';
import { defaultGraphPolicy } from '../lib/graph-policy';
import { isRowSearchUrl, readCatalogIndexOffers } from '../lib/offers';
import { isNonPublicAudience } from '../lib/search-params';
import { canonicalRecordIdentity } from '../lib/unified-merge';
import { fetchIndex, type IndexFetch } from './index-fetch';
import { datasetKeyColumns, linkIsHidden } from './index-match';
import type { CatalogMetadata, SearchSnapshot, SereneDbSearchRequestInput } from './ports';
import { findDatasetByAliasOrId, resolveCatalogDatasetBinding } from './read-binding';
import { disclosedDatasetColumns } from './read-disclosure';

/** Hard bounds keeping related-item expansion fast, deterministic, and small. */
export const RELATED_LIMITS = Object.freeze({
  maxAnchors: 2,
  maxItems: 8,
  neighborLimit: 8,
  timeoutMs: 140,
  maxQueryChars: 64,
  maxQueryTokens: 5,
  maxLabelChars: 120,
  maxRelationChars: 64,
  maxKeyParts: 16,
});

const CATALOG_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const STRUCTURED_CODE_PATTERNS: readonly RegExp[] = [
  // Rule, docket, RIN, FR document, bill ID, or numeric law code (e.g. CMS-2442-F, 2024-08363, 0938-AU68, 117-hr-3684).
  /^(?=.*\d)[a-z0-9]{1,12}(?:-[a-z0-9]{1,12})+$/i,
  // Single-token alphanumeric identifier with both letters and digits (e.g. R49334, D000191).
  /^(?=.*[a-z])(?=.*\d)[a-z0-9]{5,24}$/i,
  // Public Law citations (e.g. Pub. L. 117-58, P.L. 117-58, PL 117-58).
  /^(?:pub\.?\s*l\.?|p\.?\s*l\.?)\s+\d{1,3}-\d{1,5}$/i,
  // CFR / USC citations (e.g. 42 CFR 438, 42 CFR 438.6, 42 CFR Part 438, 42 U.S.C. 1396a).
  /^\d{1,3}\s+(?:c\.?f\.?r\.?|u\.?s\.?c\.?)\s+(?:part\s+|§+\s*)?\d[\w.-]*$/i,
  // Congressional bills and resolutions (e.g. H.R. 3684, S. 1234, H.J.Res. 58, S.Res. 58).
  /^(?:h\.?\s*r\.?|s\.?|h\.?\s*j\.?\s*res\.?|s\.?\s*j\.?\s*res\.?|h\.?\s*con\.?\s*res\.?|s\.?\s*con\.?\s*res\.?|h\.?\s*res\.?|s\.?\s*res\.?)\s+\d{1,5}$/i,
  // Executive Orders / Proclamations (e.g. E.O. 14110, EO 14110, Proc. 10000).
  /^(?:e\.?\s*o\.?|proc\.?)\s+\d{1,6}$/i,
];

export type RelatedAnchorRef = {
  catalogId: string;
  dataset: string;
  primaryKey: Record<string, string | number>;
};

export type RelatedItem = {
  title: string;
  locator: {
    catalogId: string;
    catalogTitle?: string;
    dataset: string;
    primaryKey: Record<string, string | number>;
    external?: boolean;
    datasetId?: string;
    versionId?: string;
  };
  relation: string;
  direction: 'out' | 'in';
  viaAnchor: RelatedAnchorRef;
};

/**
 * Status attached only when an eligible expansion did not complete cleanly.
 * Note: callers/edge-cache layers should avoid caching `'omitted'` or `'partial'`
 * answers as if no neighbors existed (`edge-cache.ts` follow-up).
 */
export type RelatedStatus = 'omitted' | 'partial';

export type ExpandSearchRelatedOptions = {
  snapshots: readonly SearchSnapshot[];
  reach: IndexFetch;
  hasGraphNeighborsCap?: (snapshot: SearchSnapshot) => boolean;
  resolveRowSearchUrl?: (snapshot: SearchSnapshot) => string | undefined;
  timeoutMs?: number;
  maxAnchors?: number;
  maxItems?: number;
  signal?: AbortSignal;
};

type AnchorPlan = {
  snapshot: CatalogMetadata;
  graphBaseUrl: string;
  datasetAlias: string;
  keyValues: (string | number)[];
  viaAnchor: RelatedAnchorRef;
  useDefaultPolicy: boolean;
};

type AnchorOutcome = {
  items: RelatedItem[];
  incomplete: boolean;
};

const isKeyPart = (value: unknown): value is string | number =>
  (typeof value === 'string' && value.length > 0) ||
  (typeof value === 'number' && Number.isSafeInteger(value));

const isKeyArray = (value: unknown): value is (string | number)[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.length <= RELATED_LIMITS.maxKeyParts &&
  value.every(isKeyPart);

const isPublicFullSnapshot = (snapshot: SearchSnapshot): snapshot is CatalogMetadata =>
  snapshot.audience === 'public' && !('fullSnapshot' in snapshot);

const truncateChars = (text: string, maxChars: number): string =>
  Array.from(text).slice(0, maxChars).join('').trimEnd();

/** True only for concise structured codes, citations, or statutory identifiers (never vague prose). */
export function isStructuredCodeQuery(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length < 4 || trimmed.length > RELATED_LIMITS.maxQueryChars) return false;
  if (trimmed.split(/\s+/).length > RELATED_LIMITS.maxQueryTokens) return false;
  return STRUCTURED_CODE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function isTopHitExact(answer: Record<string, unknown>): boolean {
  if (answer.exactMatch === true) return true;
  if (!Array.isArray(answer.results) || answer.results.length === 0) return false;
  const first: unknown = answer.results[0];
  if (!isObject(first) || !isObject(first.rank)) return false;
  return first.rank.tier === 0 && typeof first.rank.score === 'number' && first.rank.score > 0;
}

/** Strict high-precision trigger gate: page 1, no cursor, public scope, structured ID or exact top hit. */
export function shouldExpandRelated(
  request: SereneDbSearchRequestInput,
  answer: Record<string, unknown>,
  snapshots: readonly SearchSnapshot[],
): boolean {
  if (isNonPublicAudience(request)) return false;
  if (!snapshots.some(isPublicFullSnapshot)) return false;
  const page = Number(request.page ?? 1);
  if (!Number.isInteger(page) || page !== 1) return false;
  if (typeof request.after === 'string' && request.after.trim().length > 0) return false;
  if (!Array.isArray(answer.results) || answer.results.length === 0) return false;
  const hasIdentifier =
    typeof request.identifier === 'string' && request.identifier.trim().length > 0;
  return (
    hasIdentifier ||
    request.searchMode === 'identifier' ||
    isTopHitExact(answer) ||
    isStructuredCodeQuery(request.query)
  );
}

function graphTargetForSnapshot(
  snapshot: CatalogMetadata,
  hasGraphNeighborsCap?: (snapshot: SearchSnapshot) => boolean,
  resolveRowSearchUrl?: (snapshot: SearchSnapshot) => string | undefined,
): { url: string; useDefaultPolicy: boolean } | undefined {
  const offer = readCatalogIndexOffers(snapshot.catalog, snapshot.id).graphIndex;
  const explicitUrl =
    typeof snapshot.graphIndexUrl === 'string' ? snapshot.graphIndexUrl.trim() : '';
  if (explicitUrl) {
    if (!isRowSearchUrl(explicitUrl)) return undefined;
    const url = explicitUrl.replace(/\/+$/, '');
    return {
      url,
      useDefaultPolicy: Boolean(
        snapshot.graphIndexHasExtMeta || (offer?.hasExtMeta && offer.url === url),
      ),
    };
  }
  if (!hasGraphNeighborsCap?.(snapshot)) return undefined;
  const fallback = resolveRowSearchUrl?.(snapshot) ?? snapshot.rowSearchUrl;
  if (!fallback || !isRowSearchUrl(fallback)) return undefined;
  const url = fallback.replace(/\/+$/, '');
  return {
    url,
    useDefaultPolicy: Boolean(
      snapshot.graphIndexHasExtMeta || (offer?.hasExtMeta && offer.url === url),
    ),
  };
}

function snapshotLookup(snapshots: readonly SearchSnapshot[]) {
  const byId = new Map<string, SearchSnapshot>();
  for (const snapshot of snapshots) {
    byId.set(snapshot.id, snapshot);
    if (!byId.has(snapshot.catalog.id)) byId.set(snapshot.catalog.id, snapshot);
  }
  return byId;
}

function planAnchors(
  answer: Record<string, unknown>,
  byId: ReadonlyMap<string, SearchSnapshot>,
  maxAnchors: number,
  hasGraphNeighborsCap?: (snapshot: SearchSnapshot) => boolean,
  resolveRowSearchUrl?: (snapshot: SearchSnapshot) => string | undefined,
): AnchorPlan[] {
  if (!Array.isArray(answer.results) || maxAnchors <= 0) return [];
  const plans: AnchorPlan[] = [];
  const seenAnchors = new Set<string>();
  for (const hit of answer.results) {
    if (plans.length >= maxAnchors) break;
    if (!isObject(hit) || !isObject(hit.locator)) continue;
    const catalogId = typeof hit.locator.catalogId === 'string' ? hit.locator.catalogId.trim() : '';
    const datasetRef = typeof hit.locator.dataset === 'string' ? hit.locator.dataset.trim() : '';
    const pk = hit.locator.primaryKey;
    if (!catalogId || !datasetRef || !isObject(pk)) continue;
    const snapshot = byId.get(catalogId);
    // Fail closed on RoutingSnapshot (lacks `relationships` for `linkIsHidden`) and non-public catalogs.
    if (!snapshot || !isPublicFullSnapshot(snapshot)) continue;
    const graphTarget = graphTargetForSnapshot(snapshot, hasGraphNeighborsCap, resolveRowSearchUrl);
    if (!graphTarget) continue;
    const dataset = findDatasetByAliasOrId(snapshot, datasetRef);
    if (!dataset) continue;
    const disclosed = disclosedDatasetColumns(snapshot, dataset.id, true);
    const keyCols = datasetKeyColumns(snapshot, dataset);
    if (!keyCols.length || (disclosed && (!disclosed.size || keyCols.some((c) => !disclosed.has(c)))))
      continue;
    const keyValues: (string | number)[] = [];
    let validPk = true;
    for (const col of keyCols) {
      const value = pk[col];
      if (!isKeyPart(value)) {
        validPk = false;
        break;
      }
      keyValues.push(value);
    }
    if (!validPk) continue;
    const primaryKey = Object.fromEntries(keyCols.map((col, idx) => [col, keyValues[idx]!]));
    const anchorKey = JSON.stringify([snapshot.id, dataset.alias, keyValues]);
    if (seenAnchors.has(anchorKey)) continue;
    seenAnchors.add(anchorKey);
    plans.push({
      snapshot,
      graphBaseUrl: graphTarget.url,
      datasetAlias: dataset.alias,
      keyValues,
      viaAnchor: { catalogId: snapshot.id, dataset: dataset.alias, primaryKey },
      useDefaultPolicy: graphTarget.useDefaultPolicy,
    });
  }
  return plans;
}

function labelColumnsForGraph(snapshot: CatalogMetadata, url: string): Map<string, string> {
  const { graphIndex } = readCatalogIndexOffers(snapshot.catalog, snapshot.id);
  const declared = new Map<string, string>();
  if (graphIndex?.url === url) {
    for (const node of graphIndex.nodeTables) {
      if (!node.external && node.label) declared.set(node.dataset, node.label);
    }
  }
  return declared;
}

function relationLabel(snapshot: CatalogMetadata, edgeId: string): string {
  const rel = snapshot.catalog.relationships?.find((entry) => entry.id === edgeId);
  const meaning = rel?.meaning?.split(';')[0]?.trim().replace(/\.$/, '');
  if (meaning && meaning.length <= RELATED_LIMITS.maxRelationChars) return meaning;
  return truncateChars(edgeId, RELATED_LIMITS.maxRelationChars);
}

function formatNeighborTitle(
  dataset: string,
  key: readonly (string | number)[],
  verifiedLabel?: string,
): string {
  if (verifiedLabel) return truncateChars(verifiedLabel, RELATED_LIMITS.maxLabelChars);
  return truncateChars(`${dataset}: ${key.join(' / ')}`, RELATED_LIMITS.maxLabelChars);
}

function relatedDedupKey(item: RelatedItem, rawKey: readonly (string | number)[]): string {
  const canonical = canonicalRecordIdentity(item, item.locator.catalogId);
  if (canonical && item.locator.datasetId) return canonical;
  if (!item.locator.external && canonical) return canonical;
  return JSON.stringify([
    'ext',
    item.locator.catalogId.trim().toLowerCase(),
    item.locator.dataset.trim().toLowerCase().replace(/[-_]+/g, '_'),
    rawKey.map((part) => (typeof part === 'string' ? part.trim().toLowerCase() : part)),
  ]);
}

function projectNeighbor(
  plan: AnchorPlan,
  hop: unknown,
  labelCols: ReadonlyMap<string, string>,
  byId: ReadonlyMap<string, SearchSnapshot>,
): { item: RelatedItem; rawKey: (string | number)[] } | undefined {
  if (!isObject(hop) || isNonPublicAudience(hop)) return undefined;
  if (
    typeof hop.edgeId !== 'string' ||
    !hop.edgeId.trim() ||
    (hop.direction !== 'out' && hop.direction !== 'in') ||
    !isObject(hop.target) ||
    typeof hop.target.dataset !== 'string' ||
    !hop.target.dataset.trim() ||
    !isKeyArray(hop.target.key)
  ) {
    return undefined;
  }
  const edgeId = hop.edgeId.trim();
  if (linkIsHidden(plan.snapshot, edgeId)) return undefined;
  const target = hop.target;
  const targetKey = target.key as (string | number)[];
  const relation = relationLabel(plan.snapshot, edgeId);

  if (target.external === true) {
    const externalCatalog =
      typeof target.externalCatalog === 'string' ? target.externalCatalog.trim() : '';
    if (!CATALOG_SLUG_RE.test(externalCatalog)) return undefined;
    const extSnap = byId.get(externalCatalog);
    if (extSnap && extSnap.audience !== 'public') return undefined;
    const targetDsName = target.dataset.trim();
    if (extSnap && isPublicFullSnapshot(extSnap)) {
      const extDs = findDatasetByAliasOrId(extSnap, targetDsName);
      if (extDs) {
        const extDisclosed = disclosedDatasetColumns(extSnap, extDs.id, true);
        const extKeyCols = datasetKeyColumns(extSnap, extDs);
        if (
          extDisclosed &&
          (!extDisclosed.size || extKeyCols.some((col) => !extDisclosed.has(col)))
        ) {
          return undefined;
        }
        if (extKeyCols.length === targetKey.length) {
          let versionId: string | undefined;
          try {
            versionId = resolveCatalogDatasetBinding(extSnap, { datasetRef: extDs.id }).versionId;
          } catch {
            versionId = undefined;
          }
          const primaryKey = Object.fromEntries(
            extKeyCols.map((col, idx) => [col, targetKey[idx]!]),
          );
          return {
            rawKey: targetKey,
            item: {
              title: formatNeighborTitle(extDs.alias, targetKey),
              locator: {
                catalogId: extSnap.id,
                catalogTitle: extSnap.title,
                dataset: extDs.alias,
                datasetId: extDs.id,
                ...(versionId ? { versionId } : {}),
                primaryKey,
                external: true,
              },
              relation,
              direction: hop.direction,
              viaAnchor: plan.viaAnchor,
            },
          };
        }
      }
    }
    const positionalKey = Object.fromEntries(
      targetKey.map((part, idx) => [`key_${idx}`, part]),
    );
    return {
      rawKey: targetKey,
      item: {
        title: formatNeighborTitle(targetDsName, targetKey),
        locator: {
          catalogId: externalCatalog,
          dataset: targetDsName,
          primaryKey: positionalKey,
          external: true,
        },
        relation,
        direction: hop.direction,
        viaAnchor: plan.viaAnchor,
      },
    };
  }

  const localDs = findDatasetByAliasOrId(plan.snapshot, target.dataset.trim());
  if (!localDs) return undefined;
  const disclosed = disclosedDatasetColumns(plan.snapshot, localDs.id, true);
  const keyCols = datasetKeyColumns(plan.snapshot, localDs);
  if (
    !keyCols.length ||
    keyCols.length !== targetKey.length ||
    (disclosed && (!disclosed.size || keyCols.some((col) => !disclosed.has(col))))
  ) {
    return undefined;
  }
  const labelCol = labelCols.get(localDs.alias);
  const rawLabel = typeof target.label === 'string' ? target.label.trim() : '';
  const verifiedLabel =
    rawLabel && labelCol && disclosed?.has(labelCol) ? rawLabel : undefined;
  let versionId: string | undefined;
  try {
    versionId = resolveCatalogDatasetBinding(plan.snapshot, { datasetRef: localDs.id }).versionId;
  } catch {
    versionId = undefined;
  }
  return {
    rawKey: targetKey,
    item: {
      title: formatNeighborTitle(localDs.alias, targetKey, verifiedLabel),
      locator: {
        catalogId: plan.snapshot.id,
        catalogTitle: plan.snapshot.title,
        dataset: localDs.alias,
        datasetId: localDs.id,
        ...(versionId ? { versionId } : {}),
        primaryKey: Object.fromEntries(keyCols.map((col, idx) => [col, targetKey[idx]!])),
      },
      relation,
      direction: hop.direction,
      viaAnchor: plan.viaAnchor,
    },
  };
}

async function fetchAnchorNeighbors(
  plan: AnchorPlan,
  options: {
    reach: IndexFetch;
    signal: AbortSignal;
    deadlineAt: number;
    byId: ReadonlyMap<string, SearchSnapshot>;
  },
): Promise<AnchorOutcome> {
  const remainingMs = options.deadlineAt - Date.now();
  if (remainingMs <= 0) return { items: [], incomplete: true };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const pin = plan.snapshot.identity?.catalogSha256;
  if (typeof pin === 'string' && SHA256_HEX_RE.test(pin)) {
    headers['x-ddk-catalog-sha256'] = pin;
  }
  let reply: Awaited<ReturnType<typeof fetchIndex>>;
  try {
    reply = await fetchIndex(
      options.reach,
      `${plan.graphBaseUrl}/graph/neighbors`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          node: { dataset: plan.datasetAlias, key: plan.keyValues },
          direction: 'both',
          limit: RELATED_LIMITS.neighborLimit,
          ...(plan.useDefaultPolicy ? { fsgxPolicy: defaultGraphPolicy } : {}),
          cursor: null,
        }),
      },
      options.signal,
      Math.max(1, remainingMs),
    );
  } catch {
    return { items: [], incomplete: true };
  }
  if (!reply.response.ok || !reply.text) return { items: [], incomplete: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.text);
  } catch {
    return { items: [], incomplete: true };
  }
  if (
    !isObject(parsed) ||
    parsed.catalog !== plan.snapshot.catalog.id ||
    !Array.isArray(parsed.neighbors) ||
    isNonPublicAudience({ ...parsed, neighbors: undefined })
  ) {
    return { items: [], incomplete: true };
  }
  const labelCols = labelColumnsForGraph(plan.snapshot, plan.graphBaseUrl);
  const items: RelatedItem[] = [];
  for (const hop of parsed.neighbors) {
    const projected = projectNeighbor(plan, hop, labelCols, options.byId);
    if (projected) items.push(projected.item);
  }
  return { items, incomplete: parsed.unread === true };
}

/**
 * Attaches bounded, deduplicated 1-hop `related[]` items onto a completed search response
 * without mutating `results`, `hasMore`, `degraded`, or `exactMatch`.
 */
export async function expandSearchRelated(
  request: SereneDbSearchRequestInput,
  answer: Record<string, unknown>,
  options: ExpandSearchRelatedOptions,
): Promise<Record<string, unknown>> {
  if (!shouldExpandRelated(request, answer, options.snapshots)) return answer;
  const maxAnchors = options.maxAnchors ?? RELATED_LIMITS.maxAnchors;
  const maxItems = options.maxItems ?? RELATED_LIMITS.maxItems;
  const timeoutMs = options.timeoutMs ?? RELATED_LIMITS.timeoutMs;
  if (maxItems <= 0 || timeoutMs <= 0) return answer;

  const byId = snapshotLookup(options.snapshots);
  const plans = planAnchors(
    answer,
    byId,
    maxAnchors,
    options.hasGraphNeighborsCap,
    options.resolveRowSearchUrl,
  );
  if (!plans.length) return answer;

  options.signal?.throwIfAborted();
  const deadline = new AbortController();
  const deadlineAt = Date.now() + timeoutMs;
  const timer = setTimeout(
    () => deadline.abort(new DOMException('Related graph expansion timed out.', 'TimeoutError')),
    timeoutMs,
  );
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;

  let outcomes: PromiseSettledResult<AnchorOutcome>[];
  try {
    outcomes = await Promise.allSettled(
      plans.map((plan) =>
        fetchAnchorNeighbors(plan, { reach: options.reach, signal, deadlineAt, byId }),
      ),
    );
  } finally {
    clearTimeout(timer);
  }
  options.signal?.throwIfAborted();

  const seen = new Set<string>();
  for (const hit of answer.results as unknown[]) {
    const id = canonicalRecordIdentity(hit);
    if (id) seen.add(id);
  }

  let anyIncomplete = false;
  const collected: Array<{ item: RelatedItem; rawKey: (string | number)[]; order: number }> = [];
  let order = 0;
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') {
      anyIncomplete = true;
      continue;
    }
    if (outcome.value.incomplete) anyIncomplete = true;
    for (const item of outcome.value.items) {
      const rawKey = Object.values(item.locator.primaryKey);
      const dedupKey = relatedDedupKey(item, rawKey);
      const urnOrLocal = canonicalRecordIdentity(item, item.locator.catalogId);
      if (seen.has(dedupKey) || (urnOrLocal && seen.has(urnOrLocal))) continue;
      seen.add(dedupKey);
      if (urnOrLocal) seen.add(urnOrLocal);
      collected.push({ item, rawKey, order: order++ });
    }
  }

  // Prefer cross-catalog external links ahead of same-catalog rows while keeping worker order.
  collected.sort(
    (a, b) =>
      Number(Boolean(b.item.locator.external)) - Number(Boolean(a.item.locator.external)) ||
      a.order - b.order,
  );
  const related = collected.slice(0, maxItems).map((entry) => entry.item);

  if (related.length === 0) {
    return anyIncomplete ? { ...answer, relatedStatus: 'omitted' satisfies RelatedStatus } : answer;
  }
  return {
    ...answer,
    related,
    ...(anyIncomplete ? { relatedStatus: 'partial' satisfies RelatedStatus } : {}),
  };
}
