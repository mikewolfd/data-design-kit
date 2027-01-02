/**
 * Bounded 1-hop graph related-items expansion for structured-code, exact-ID, and substantive multi-term queries.
 *
 * Dependency tier: Worker / Web-standard runtime only (no Node, `row-search.ts`, or third-party imports).
 */
import { isObject } from '../domain/exact';
import { defaultGraphPolicy } from '../lib/graph-policy';
import { CATALOG_INDEX_OFFERS_EXT, isRowSearchUrl, readCatalogIndexOffers } from '../lib/offers';
import { isNonPublicAudience } from '../lib/search-params';
import { fetchIndex, type IndexFetch } from './index-fetch';
import { datasetKeyColumns, linkIsHidden } from './index-match';
import type {
  CatalogMetadata,
  RoutingDataset,
  RoutingSnapshot,
  SearchSnapshot,
  SereneDbSearchRequestInput,
} from './ports';
import { findDatasetByAliasOrId, resolveCatalogDatasetBinding } from './read-binding';
import { disclosedDatasetColumns } from './read-disclosure';

/**
 * Hard bounds keeping related-item expansion fast, deterministic, and small.
 * `maxQueryChars` and `maxQueryTokens` apply to `isStructuredCodeQuery` only;
 * `shouldExpandRelated` also expands substantive multi-term public queries regardless of length.
 */
export const RELATED_LIMITS = Object.freeze({
  maxAnchors: 2,
  maxItems: 8,
  neighborLimit: 8,
  timeoutMs: 750,
  maxQueryChars: 64,
  maxQueryTokens: 5,
  maxLabelChars: 120,
  maxRelationChars: 64,
  maxKeyParts: 16,
});

const CATALOG_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const OPAQUE_SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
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
 * Status attached only when an eligible expansion experienced a transient failure,
 * timeout, or unread truncation. `edge-cache.ts` bypasses caching when set.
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
  snapshot: SearchSnapshot;
  graphBaseUrl: string;
  datasetAlias: string;
  keyValues: (string | number)[];
  viaAnchor: RelatedAnchorRef;
  useDefaultPolicy: boolean;
  needsFullSnapshot: boolean;
};

type ProjectedNeighbor = {
  item: RelatedItem;
  rawKey: (string | number)[];
};

type AnchorOutcome = {
  projected: ProjectedNeighbor[];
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

function hasOpaqueSha256Key(key: readonly (string | number)[]): boolean {
  return key.some((part) => typeof part === 'string' && OPAQUE_SHA256_HEX_RE.test(part.trim()));
}

const isPublicSnapshot = (snapshot: SearchSnapshot): boolean => snapshot.audience === 'public';

const isPublicFullSnapshot = (snapshot: SearchSnapshot): snapshot is CatalogMetadata =>
  snapshot.audience === 'public' && !('fullSnapshot' in snapshot);

const isPublicRoutingSnapshot = (snapshot: SearchSnapshot): snapshot is RoutingSnapshot =>
  snapshot.audience === 'public' && 'fullSnapshot' in snapshot;

const truncateChars = (text: string, maxChars: number): string =>
  Array.from(text).slice(0, maxChars).join('').trimEnd();

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const normalizeDatasetAlias = (value: string): string =>
  value.trim().toLowerCase().replace(/[-_]+/g, '_');

function stableKeyValue(value: unknown): unknown {
  if (typeof value === 'string') return value.trim().toLowerCase();
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : { $nonFinite: String(value) };
  if (typeof value === 'boolean' || value === null) return value;
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (Array.isArray(value)) return value.map(stableKeyValue);
  if (isObject(value)) {
    const entries = Object.keys(value)
      .map((rawKey) => ({ rawKey, normKey: rawKey.trim().toLowerCase() }))
      .sort((a, b) => compareText(a.normKey, b.normKey) || compareText(a.rawKey, b.rawKey));
    return Object.fromEntries(
      entries.map(({ rawKey, normKey }) => [normKey, stableKeyValue(value[rawKey])]),
    );
  }
  return String(value);
}

function canonicalPrimaryKey(pk: unknown): string | undefined {
  if (!isObject(pk)) return undefined;
  const rawKeys = Object.keys(pk);
  if (rawKeys.length === 0) return undefined;
  const entries = rawKeys
    .map((rawKey) => ({
      rawKey,
      normKey: rawKey.trim().toLowerCase(),
      val: stableKeyValue(pk[rawKey]),
    }))
    .sort((a, b) => compareText(a.normKey, b.normKey) || compareText(a.rawKey, b.rawKey))
    .map(({ normKey, val }) => [normKey, val]);
  return JSON.stringify(entries);
}

/** Matches `unified-merge.ts` dual-key identity so hits with and without `datasetId` deduplicate cleanly. */
function recordIdentityKeys(
  item: unknown,
  fallbackCatalogId?: string,
): { urnKey?: string; localKey?: string } {
  if (!isObject(item) || !isObject(item.locator)) return {};
  const pk = canonicalPrimaryKey(item.locator.primaryKey);
  if (!pk) return {};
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
  return { ...(urnKey ? { urnKey } : {}), ...(localKey ? { localKey } : {}) };
}

function isFullyDisclosedRoutingDataset(
  snapshot: RoutingSnapshot,
  ref: string,
): RoutingDataset | undefined {
  const route = snapshot.catalog.datasets.find((d) => d.id === ref || d.alias === ref);
  if (
    !route ||
    route.disclosure !== 'disclosed' ||
    route.withheldColumns.length > 0 ||
    !route.keyColumns.length ||
    !route.keyColumns.every((col) => route.disclosedColumns.includes(col))
  ) {
    return undefined;
  }
  return route;
}

/** True only for concise structured codes, citations, or statutory identifiers (never vague prose). */
export function isStructuredCodeQuery(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length < 4 || trimmed.length > RELATED_LIMITS.maxQueryChars) return false;
  if (trimmed.split(/\s+/).length > RELATED_LIMITS.maxQueryTokens) return false;
  return STRUCTURED_CODE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** True for substantive multi-term queries (2+ alphanumeric tokens of 2+ chars), regardless of query length. */
export function isSubstantiveMultiTermQuery(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length < 2) return false;
  const tokens = trimmed.split(/\s+/).filter((token) => /[\p{L}\p{N}]{2,}/u.test(token));
  return tokens.length >= 2;
}

function isTopHitExact(answer: Record<string, unknown>): boolean {
  if (answer.exactMatch === true) return true;
  if (!Array.isArray(answer.results) || answer.results.length === 0) return false;
  const first: unknown = answer.results[0];
  if (!isObject(first) || !isObject(first.rank)) return false;
  return first.rank.tier === 0 && typeof first.rank.score === 'number' && first.rank.score > 0;
}

/** Fail-closed public-only trigger gate: page 1, no cursor, non-empty results, identifier/code/exact hit or substantive multi-term query. */
export function shouldExpandRelated(
  request: SereneDbSearchRequestInput,
  answer: Record<string, unknown>,
  snapshots: readonly SearchSnapshot[],
): boolean {
  if (isNonPublicAudience(request)) return false;
  if (!snapshots.some(isPublicSnapshot)) return false;
  const page = Number(request.page ?? 1);
  if (!Number.isInteger(page) || page !== 1) return false;
  if (typeof request.after === 'string' && request.after.trim().length > 0) return false;
  if (!Array.isArray(answer.results) || answer.results.length === 0) return false;
  const hasIdentifier =
    typeof request.identifier === 'string' && request.identifier.trim().length > 0;
  if (hasIdentifier || request.searchMode === 'identifier') return true;
  const queryText = typeof request.query === 'string' ? request.query.trim() : '';
  if (queryText.length < 2) return false;
  return (
    isTopHitExact(answer) ||
    isStructuredCodeQuery(queryText) ||
    isSubstantiveMultiTermQuery(queryText)
  );
}

function graphTargetForSnapshot(
  snapshot: SearchSnapshot,
  hasGraphNeighborsCap?: (snapshot: SearchSnapshot) => boolean,
  resolveRowSearchUrl?: (snapshot: SearchSnapshot) => string | undefined,
): { url: string; useDefaultPolicy: boolean } | undefined {
  if (isPublicRoutingSnapshot(snapshot)) {
    // Only trust an explicit `graphIndexUrl` on RoutingSnapshot; never guess from `rowSearchUrl`.
    const explicitUrl =
      typeof snapshot.graphIndexUrl === 'string' ? snapshot.graphIndexUrl.trim() : '';
    if (!explicitUrl || !isRowSearchUrl(explicitUrl)) return undefined;
    return { url: explicitUrl.replace(/\/+$/, ''), useDefaultPolicy: false };
  }
  if (!isPublicFullSnapshot(snapshot)) return undefined;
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
    if (!snapshot || !isPublicSnapshot(snapshot)) continue;
    const graphTarget = graphTargetForSnapshot(snapshot, hasGraphNeighborsCap, resolveRowSearchUrl);
    if (!graphTarget) continue;
    const dataset = findDatasetByAliasOrId(snapshot, datasetRef);
    if (!dataset) continue;
    const disclosed = disclosedDatasetColumns(snapshot, dataset.id, true);
    const keyCols = datasetKeyColumns(snapshot, dataset);
    if (
      !keyCols.length ||
      (disclosed && (!disclosed.size || keyCols.some((c) => !disclosed.has(c))))
    )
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
    // Partial RoutingSnapshot anchors hydrate full metadata so `linkIsHidden` is always enforced.
    const needsFullSnapshot =
      isPublicRoutingSnapshot(snapshot) && !isFullyDisclosedRoutingDataset(snapshot, dataset.id);
    plans.push({
      snapshot,
      graphBaseUrl: graphTarget.url,
      datasetAlias: dataset.alias,
      keyValues,
      viaAnchor: { catalogId: snapshot.id, dataset: dataset.alias, primaryKey },
      useDefaultPolicy: graphTarget.useDefaultPolicy,
      needsFullSnapshot,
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

function relationLabel(snapshot: SearchSnapshot, edgeId: string): string {
  if (isPublicFullSnapshot(snapshot)) {
    const rel = snapshot.catalog.relationships?.find((entry) => entry.id === edgeId);
    const meaning = rel?.meaning?.split(';')[0]?.trim().replace(/\.$/, '');
    if (meaning && meaning.length <= RELATED_LIMITS.maxRelationChars) return meaning;
  }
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

function positionalExternalDedupKey(
  item: RelatedItem,
  rawKey: readonly (string | number)[],
): string {
  return JSON.stringify([
    'ext',
    item.locator.catalogId.trim().toLowerCase(),
    normalizeDatasetAlias(item.locator.dataset),
    rawKey.map((part) => (typeof part === 'string' ? part.trim().toLowerCase() : part)),
  ]);
}

const VISIBILITY_RANK_FIELD = 'visibility_rank';

function isVisibilityRankZero(value: unknown): boolean {
  return value === 0 || value === '0';
}

function hasVisibilityRankDeclaration(table: unknown): boolean {
  if (!isObject(table)) return false;
  if (
    isObject(table.suggestFilters) &&
    Object.hasOwn(table.suggestFilters, VISIBILITY_RANK_FIELD)
  ) {
    return true;
  }
  for (const key of ['metadataFields', 'facets', 'payloadFields'] as const) {
    const cols = table[key];
    if (Array.isArray(cols) && cols.includes(VISIBILITY_RANK_FIELD)) return true;
  }
  return false;
}

function snapshotDatasetRequiresVisibilityRankZero(
  snapshot: SearchSnapshot,
  datasetAlias: string,
): boolean {
  if (isPublicRoutingSnapshot(snapshot)) {
    const route = snapshot.catalog.datasets.find(
      (d) => d.alias === datasetAlias || d.id === datasetAlias,
    );
    return Boolean(
      route?.disclosedColumns?.includes(VISIBILITY_RANK_FIELD) ||
      route?.withheldColumns?.includes(VISIBILITY_RANK_FIELD),
    );
  }
  const offers = readCatalogIndexOffers(snapshot.catalog, snapshot.id);
  if (
    hasVisibilityRankDeclaration(
      offers.rowSearch?.tables?.find((t) => t.dataset === datasetAlias),
    ) ||
    hasVisibilityRankDeclaration(
      offers.exactKeyIndex?.tables?.find((t) => t.dataset === datasetAlias),
    )
  ) {
    return true;
  }
  const ext = isObject(snapshot.catalog.extensions)
    ? snapshot.catalog.extensions[CATALOG_INDEX_OFFERS_EXT]
    : undefined;
  if (isObject(ext)) {
    for (const plane of ['rowSearch', 'exactKeyIndex'] as const) {
      const entry = ext[plane];
      if (
        isObject(entry) &&
        Array.isArray(entry.tables) &&
        entry.tables.some(
          (t) => isObject(t) && t.dataset === datasetAlias && hasVisibilityRankDeclaration(t),
        )
      ) {
        return true;
      }
    }
  }
  const props = snapshot.definitions?.[datasetAlias]?.properties;
  return Boolean(props?.some((prop) => prop.name === VISIBILITY_RANK_FIELD));
}

function hopPassesVisibilityRankZero(
  hop: Record<string, unknown>,
  target: Record<string, unknown>,
  guarded: boolean,
): boolean {
  const candidates: unknown[] = [];
  if (Object.hasOwn(hop, VISIBILITY_RANK_FIELD)) candidates.push(hop[VISIBILITY_RANK_FIELD]);
  if (isObject(hop.metadata) && Object.hasOwn(hop.metadata, VISIBILITY_RANK_FIELD)) {
    candidates.push(hop.metadata[VISIBILITY_RANK_FIELD]);
  }
  if (Object.hasOwn(target, VISIBILITY_RANK_FIELD)) candidates.push(target[VISIBILITY_RANK_FIELD]);
  if (isObject(target.metadata) && Object.hasOwn(target.metadata, VISIBILITY_RANK_FIELD)) {
    candidates.push(target.metadata[VISIBILITY_RANK_FIELD]);
  }
  if (candidates.length === 0) return !guarded;
  return candidates.every(isVisibilityRankZero);
}

function projectNeighbor(
  plan: AnchorPlan,
  effectiveSnapshot: SearchSnapshot,
  hop: unknown,
  labelCols: ReadonlyMap<string, string>,
  byId: ReadonlyMap<string, SearchSnapshot>,
): ProjectedNeighbor | undefined {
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
  if (isPublicFullSnapshot(effectiveSnapshot) && linkIsHidden(effectiveSnapshot, edgeId)) {
    return undefined;
  }
  const target = hop.target;
  const targetKey = target.key as (string | number)[];
  const targetDsName = target.dataset.trim();
  const relation = relationLabel(effectiveSnapshot, edgeId);

  if (target.external === true) {
    if (hasOpaqueSha256Key(targetKey)) return undefined;
    const externalCatalog =
      typeof target.externalCatalog === 'string' ? target.externalCatalog.trim() : '';
    if (!CATALOG_SLUG_RE.test(externalCatalog)) return undefined;
    const extSnap = byId.get(externalCatalog);
    // When an external peer snapshot is loaded (CatalogMetadata or RoutingSnapshot),
    // enforce audience, dataset existence, key disclosure, and key arity fail-closed.
    if (extSnap !== undefined) {
      if (!isPublicSnapshot(extSnap)) return undefined;
      const extDs = findDatasetByAliasOrId(extSnap, targetDsName);
      if (!extDs) return undefined;
      if (
        !hopPassesVisibilityRankZero(
          hop,
          target,
          snapshotDatasetRequiresVisibilityRankZero(extSnap, extDs.alias),
        )
      ) {
        return undefined;
      }
      const extDisclosed = disclosedDatasetColumns(extSnap, extDs.id, true);
      const extKeyCols = datasetKeyColumns(extSnap, extDs);
      if (
        !extKeyCols.length ||
        extKeyCols.length !== targetKey.length ||
        (extDisclosed && (!extDisclosed.size || extKeyCols.some((col) => !extDisclosed.has(col))))
      ) {
        return undefined;
      }
      let versionId: string | undefined;
      if (isPublicRoutingSnapshot(extSnap)) {
        versionId = extSnap.catalog.datasets.find((d) => d.id === extDs.id)?.versionId ?? undefined;
      } else {
        try {
          versionId = resolveCatalogDatasetBinding(extSnap, { datasetRef: extDs.id }).versionId;
        } catch {
          versionId = undefined;
        }
      }
      const primaryKey = Object.fromEntries(extKeyCols.map((col, idx) => [col, targetKey[idx]!]));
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
    if (!hopPassesVisibilityRankZero(hop, target, false)) return undefined;
    const positionalKey = Object.fromEntries(targetKey.map((part, idx) => [`key_${idx}`, part]));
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

  // Zero-R2-read RoutingSnapshot fast path: only allow fully disclosed local target datasets and omit unverified labels.
  if (isPublicRoutingSnapshot(effectiveSnapshot)) {
    if (hasOpaqueSha256Key(targetKey)) return undefined;
    const localRoute = isFullyDisclosedRoutingDataset(effectiveSnapshot, targetDsName);
    if (
      !localRoute ||
      localRoute.versionId === null ||
      localRoute.keyColumns.length !== targetKey.length
    ) {
      return undefined;
    }
    if (
      !hopPassesVisibilityRankZero(
        hop,
        target,
        snapshotDatasetRequiresVisibilityRankZero(effectiveSnapshot, localRoute.alias),
      )
    ) {
      return undefined;
    }
    return {
      rawKey: targetKey,
      item: {
        title: formatNeighborTitle(localRoute.alias, targetKey),
        locator: {
          catalogId: effectiveSnapshot.id,
          catalogTitle: effectiveSnapshot.title,
          dataset: localRoute.alias,
          datasetId: localRoute.id,
          versionId: localRoute.versionId,
          primaryKey: Object.fromEntries(
            localRoute.keyColumns.map((col, idx) => [col, targetKey[idx]!]),
          ),
        },
        relation,
        direction: hop.direction,
        viaAnchor: plan.viaAnchor,
      },
    };
  }

  const localDs = findDatasetByAliasOrId(effectiveSnapshot, targetDsName);
  if (!localDs) return undefined;
  if (
    !hopPassesVisibilityRankZero(
      hop,
      target,
      snapshotDatasetRequiresVisibilityRankZero(effectiveSnapshot, localDs.alias),
    )
  ) {
    return undefined;
  }
  const disclosed = disclosedDatasetColumns(effectiveSnapshot, localDs.id, true);
  const keyCols = datasetKeyColumns(effectiveSnapshot, localDs);
  if (
    !keyCols.length ||
    keyCols.length !== targetKey.length ||
    (disclosed && (!disclosed.size || keyCols.some((col) => !disclosed.has(col))))
  ) {
    return undefined;
  }
  const labelCol = labelCols.get(localDs.alias);
  const rawLabel = typeof target.label === 'string' ? target.label.trim() : '';
  const verifiedLabel = rawLabel && labelCol && disclosed?.has(labelCol) ? rawLabel : undefined;
  if (!verifiedLabel && hasOpaqueSha256Key(targetKey)) return undefined;
  let versionId: string | undefined;
  try {
    versionId = resolveCatalogDatasetBinding(effectiveSnapshot, {
      datasetRef: localDs.id,
    }).versionId;
  } catch {
    versionId = undefined;
  }
  return {
    rawKey: targetKey,
    item: {
      title: formatNeighborTitle(localDs.alias, targetKey, verifiedLabel),
      locator: {
        catalogId: effectiveSnapshot.id,
        catalogTitle: effectiveSnapshot.title,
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

async function raceWithDeadline<T>(
  work: Promise<T>,
  signal: AbortSignal,
  remainingMs: number,
): Promise<T> {
  if (remainingMs <= 0 || signal.aborted) {
    throw signal.reason ?? new DOMException('Related graph expansion timed out.', 'TimeoutError');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new DOMException('Related graph expansion timed out.', 'TimeoutError')),
      remainingMs,
    );
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
    void work.catch(() => {});
  }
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
  let effectiveSnapshot: SearchSnapshot = plan.snapshot;
  let keyValues = plan.keyValues;
  if (plan.needsFullSnapshot) {
    if (!isPublicRoutingSnapshot(plan.snapshot)) return { projected: [], incomplete: true };
    let full: CatalogMetadata;
    try {
      full = await raceWithDeadline(
        plan.snapshot.fullSnapshot(options.signal),
        options.signal,
        options.deadlineAt - Date.now(),
      );
    } catch {
      return { projected: [], incomplete: true };
    }
    if (
      !isPublicFullSnapshot(full) ||
      full.id !== plan.snapshot.id ||
      full.catalog.id !== plan.snapshot.catalog.id
    ) {
      return { projected: [], incomplete: true };
    }
    const fullDs = findDatasetByAliasOrId(full, plan.datasetAlias);
    if (!fullDs) return { projected: [], incomplete: true };
    const fullDisclosed = disclosedDatasetColumns(full, fullDs.id, true);
    const fullKeys = datasetKeyColumns(full, fullDs);
    if (
      !fullKeys.length ||
      fullKeys.length !== plan.keyValues.length ||
      !fullKeys.every((col) => Object.hasOwn(plan.viaAnchor.primaryKey, col)) ||
      (fullDisclosed && (!fullDisclosed.size || fullKeys.some((col) => !fullDisclosed.has(col))))
    ) {
      return { projected: [], incomplete: true };
    }
    keyValues = fullKeys.map((col) => plan.viaAnchor.primaryKey[col]!);
    effectiveSnapshot = full;
  }

  const remainingMs = options.deadlineAt - Date.now();
  if (remainingMs <= 0) return { projected: [], incomplete: true };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const pin = effectiveSnapshot.identity?.catalogSha256;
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
          node: { dataset: plan.datasetAlias, key: keyValues },
          direction: 'both',
          limit: RELATED_LIMITS.neighborLimit,
          ...(plan.useDefaultPolicy ? { fsgxPolicy: defaultGraphPolicy } : {}),
        }),
      },
      options.signal,
      Math.max(1, remainingMs),
    );
  } catch {
    return { projected: [], incomplete: true };
  }
  // Deterministic absence (`404` missing graph plane or `501` unsupported) is cacheable with no error flag.
  if (reply.response.status === 404 || reply.response.status === 501) {
    return { projected: [], incomplete: false };
  }
  if (!reply.response.ok || !reply.text) return { projected: [], incomplete: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.text);
  } catch {
    return { projected: [], incomplete: true };
  }
  if (
    !isObject(parsed) ||
    parsed.catalog !== effectiveSnapshot.catalog.id ||
    !Array.isArray(parsed.neighbors) ||
    isNonPublicAudience({ ...parsed, neighbors: undefined })
  ) {
    return { projected: [], incomplete: true };
  }
  const labelCols = isPublicFullSnapshot(effectiveSnapshot)
    ? labelColumnsForGraph(effectiveSnapshot, plan.graphBaseUrl)
    : new Map<string, string>();
  const projected: ProjectedNeighbor[] = [];
  for (const hop of parsed.neighbors) {
    const entry = projectNeighbor(plan, effectiveSnapshot, hop, labelCols, options.byId);
    if (entry) projected.push(entry);
  }
  return { projected, incomplete: parsed.unread === true };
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
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline.signal])
    : deadline.signal;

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
    const ids = recordIdentityKeys(hit);
    if (ids.urnKey) seen.add(ids.urnKey);
    if (ids.localKey) seen.add(ids.localKey);
  }

  let anyIncomplete = false;
  const collected: Array<{ item: RelatedItem; order: number }> = [];
  let order = 0;
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') {
      anyIncomplete = true;
      continue;
    }
    if (outcome.value.incomplete) anyIncomplete = true;
    for (const { item, rawKey } of outcome.value.projected) {
      const ids = recordIdentityKeys(item, item.locator.catalogId);
      const extKey = item.locator.datasetId ? undefined : positionalExternalDedupKey(item, rawKey);
      if (
        (ids.urnKey && seen.has(ids.urnKey)) ||
        (ids.localKey && seen.has(ids.localKey)) ||
        (extKey && seen.has(extKey))
      ) {
        continue;
      }
      if (ids.urnKey) seen.add(ids.urnKey);
      if (ids.localKey) seen.add(ids.localKey);
      if (extKey) seen.add(extKey);
      collected.push({ item, order: order++ });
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
