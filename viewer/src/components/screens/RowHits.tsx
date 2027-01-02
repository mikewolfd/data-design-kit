import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { request } from '../../lib/client';
import { resolveProvenanceBadge, shouldShowProvenanceBadge } from '../../lib/browser/candor-badges';
import type {
  CoverageCandorMeta,
  DidYouMeanSuggestion,
  DisplayProvenance,
  TableNotice,
} from '../../lib/browser/wire-contracts';
import { safeLink } from '../../lib/display';
import { whereOf, trailHref } from '../../lib/screens/follow';
import { screenHref } from '../../lib/screens/links';
import { columnWords, count, firstTables } from '../../lib/screens/names';
import type { Row } from '../../lib/screens/rows';
import { CoverageCandorBanner } from './CoverageCandorBanner';
import { ProvenanceBadge } from './ProvenanceBadge';
import { RowFacets } from './RowFacets';
import type { Shelf } from './SearchScreen';

type Span = [number, number] | { start: number; end: number };
export type RelatedAnchorRef = {
  catalogId: string;
  dataset: string;
  primaryKey?: Row;
};
export type RelatedChip = {
  title: string;
  locator: {
    catalogId: string;
    catalogTitle?: string;
    dataset: string;
    datasetId?: string;
    primaryKey?: Row;
    external?: boolean;
  };
  relation: string;
  direction?: 'out' | 'in';
  viaAnchor?: RelatedAnchorRef;
};
export type DateKind = 'published' | 'currency' | 'updated';
export type Hit = {
  title?: string;
  publication_date?: string;
  updatedAt?: string;
  asOfDate?: string;
  dateKind?: DateKind;
  stage?: string;
  agency?: string;
  excerpt?: string;
  url?: string;
  source_url?: string;
  snippet?: { text?: string; spans?: Span[]; highlights?: Span[]; redacted?: boolean };
  locator?: { catalogId: string; dataset: string; kind?: 'dataset_overview'; primaryKey?: Row };
  provenance?: DisplayProvenance;
};
export type Found = {
  results?: Hit[];
  related?: RelatedChip[];
  hasMore?: boolean;
  degraded?: boolean;
  /** Parts of the catalog the search did not get an answer from. */
  skippedCatalogs?: { reason?: string }[];
  /** Informational routing notes (ddk-6h6j) — never treated as skipped-catalog errors. */
  tableNotices?: TableNotice[];
  coverageCandor?: CoverageCandorMeta;
  didYouMean?: DidYouMeanSuggestion | null;
};
export type Inside = Record<string, Found | 'looking' | 'failed'>;

const most = 20;
const few = 5;
/** A search over a large catalog's rows can take over 15 seconds. The search service itself stops at 25. */
const patience = 30_000;
const reasonsOf = (found: Found): string[] =>
  /* One source inside a catalog is named before its reason, as in “members:no_searchable_text”. */
  (found.skippedCatalogs ?? []).map(({ reason = '' }) => reason.slice(reason.lastIndexOf(':') + 1));
/** Reasons that may be gone a moment later. Every other one gives the same answer each time. */
const passing = /timeout|unavailable|busy|error|failed|interrupted/;
/** Part of the search did not answer this time, so asking again may help. */
export const isLate = (found: Found): boolean =>
  reasonsOf(found).some((reason) => passing.test(reason));
/** A table that changed after it was prepared for search. Its rows were searched as they were then. */
const older = 'older_index';
/** A table the search didn't get to the end of. Its name comes first, as in “bills:not_fully_searched”. */
const cutShort = 'not_fully_searched';
const cutTables = (found: Found): string[] =>
  (found.skippedCatalogs ?? []).flatMap(({ reason = '' }) =>
    reason.endsWith(`:${cutShort}`) ? [reason.slice(0, -cutShort.length - 1)] : [],
  );
/** Part of the catalog can't be searched at all, however often someone asks. */
export const hasClosedRows = (found: Found): boolean =>
  reasonsOf(found).some(
    (reason) => !passing.test(reason) && reason !== older && reason !== cutShort,
  );
const isOlder = (found: Found): boolean => reasonsOf(found).includes(older);

/** The words around a match, with the match itself marked. Text the publisher withholds never gets here. */
function Around({ snippet }: { snippet: NonNullable<Hit['snippet']> }) {
  const text = snippet.redacted ? '' : (snippet.text ?? '');
  const spans = [...(snippet.spans ?? []), ...(snippet.highlights ?? [])]
    .map((span) => (Array.isArray(span) ? span : ([span.start, span.end] as const)))
    .filter(([from, to]) => from >= 0 && to > from && to <= text.length)
    .sort((a, b) => a[0] - b[0]);
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [from, to] of spans) {
    if (to <= at) continue;
    if (from > at) parts.push(text.slice(at, from));
    parts.push(<mark key={from}>{text.slice(Math.max(at, from), to)}</mark>);
    at = to;
  }
  return (
    <>
      {parts}
      {text.slice(at)}
    </>
  );
}

const STAGE_BADGES: ReadonlyMap<
  string,
  { label: string; tone: 'final' | 'proposed' | 'warning' | 'correction' | 'authority' | 'neutral' }
> = new Map([
  ['final rule', { label: 'FINAL', tone: 'final' }],
  ['final', { label: 'FINAL', tone: 'final' }],
  ['proposed rule', { label: 'PROPOSED', tone: 'proposed' }],
  ['proposed', { label: 'PROPOSED', tone: 'proposed' }],
  ['interim final rule', { label: 'INTERIM FINAL', tone: 'proposed' }],
  ['withdrawal', { label: 'WITHDRAWN', tone: 'warning' }],
  ['withdrawn', { label: 'WITHDRAWN', tone: 'warning' }],
  ['vacated', { label: 'VACATED', tone: 'warning' }],
  ['correction', { label: 'CORRECTION', tone: 'correction' }],
  ['notice', { label: 'NOTICE', tone: 'neutral' }],
  ['statute', { label: 'STATUTE', tone: 'authority' }],
  ['public law', { label: 'STATUTE', tone: 'authority' }],
  ['cfr', { label: 'CFR', tone: 'authority' }],
  ['dataset', { label: 'DATASET', tone: 'neutral' }],
]);

function stageBadge(raw?: string): { label: string; tone: string } | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return (
    STAGE_BADGES.get(trimmed.toLowerCase()) ?? { label: trimmed.toUpperCase(), tone: 'neutral' }
  );
}

const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;
const SYNTHETIC_KEY_RE = /^key_\d+$/;

function datePart(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return ISO_DATE_PREFIX_RE.test(trimmed) ? trimmed.slice(0, 10) : trimmed;
}

/** Honest date label preserving publication_date, asOfDate, and updatedAt strictly distinct. */
function formatHitDate(hit: Hit): string | undefined {
  const pub = datePart(hit.publication_date);
  const asOf = datePart(hit.asOfDate);
  const upd = datePart(hit.updatedAt);
  const labels: string[] = [];
  if (hit.dateKind === 'currency') {
    if (asOf) labels.push(`As of ${asOf}`);
    else if (pub) labels.push(`As of ${pub}`);
    if (upd && upd !== asOf && upd !== pub) labels.push(`Updated ${upd}`);
  } else if (hit.dateKind === 'updated') {
    if (upd) labels.push(`Updated ${upd}`);
    else if (pub) labels.push(`Updated ${pub}`);
    if (asOf && asOf !== upd && asOf !== pub) labels.push(`As of ${asOf}`);
  } else {
    if (pub) labels.push(`Published ${pub}`);
    if (asOf && asOf !== pub) labels.push(`As of ${asOf}`);
    if (upd && upd !== pub && upd !== asOf) labels.push(`Updated ${upd}`);
  }
  return labels.length ? labels.join(' · ') : undefined;
}

function officialSource(hit: Hit): { href: string; label: string } | undefined {
  const href = safeLink(hit.source_url ?? '') ?? safeLink(hit.url ?? '');
  if (!href) return undefined;
  try {
    const host = new URL(href).hostname.replace(/^www\./, '');
    return { href, label: host ? `Official source (${host})` : 'Official source' };
  } catch {
    return { href, label: 'Official source' };
  }
}

function samePrimaryKey(a?: Row, b?: Row): boolean {
  if (!a || !b) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (!aKeys.length || aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key) =>
      Object.hasOwn(b, key) &&
      String(a[key]).trim().toLowerCase() === String(b[key]).trim().toLowerCase(),
  );
}

function matchesAnchor(hit: Hit, anchor?: RelatedAnchorRef): boolean {
  if (!anchor || !hit.locator) return false;
  if (anchor.catalogId !== hit.locator.catalogId || anchor.dataset !== hit.locator.dataset) {
    return false;
  }
  return samePrimaryKey(anchor.primaryKey, hit.locator.primaryKey);
}

function chipHref(item: RelatedChip): string | undefined {
  const place = { catalog: item.locator.catalogId, dataset: item.locator.dataset };
  const pk = item.locator.primaryKey;
  const pkKeys = pk ? Object.keys(pk) : [];
  // Unresolved cross-catalog external stubs and synthetic key_N placeholders fall back to dataset screen.
  const isUnresolvedExternal = Boolean(item.locator.external && !item.locator.datasetId);
  const hasSyntheticKey = pkKeys.some((key) => SYNTHETIC_KEY_RE.test(key));
  if (!isUnresolvedExternal && !hasSyntheticKey && pk && pkKeys.length > 0) {
    const where = whereOf(pk, pkKeys);
    if (where) return trailHref([{ place, where }]);
  }
  return screenHref('dataset', place);
}

function RelatedChips({ items }: { items: readonly RelatedChip[] }) {
  if (!items.length) return null;
  return (
    <ul className="hit-related" aria-label="Related records">
      {items.slice(0, 8).map((item, idx) => {
        const href = chipHref(item);
        const label = item.title?.trim() || item.locator.dataset.trim() || 'Related record';
        const relation = item.relation?.trim();
        return (
          <li key={`${item.locator.catalogId}/${item.locator.dataset}/${idx}`}>
            {href ? (
              <a className="hit-chip" href={href}>
                <span>{label}</span>
                {relation && <span className="quiet hit-chip-rel">{relation}</span>}
              </a>
            ) : (
              <span className="hit-chip">
                <span>{label}</span>
                {relation && <span className="quiet hit-chip-rel">{relation}</span>}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Where one hit leads: its row, else the publisher's page, else the dataset it is in. */
function hitHref({ locator, source_url, url }: Hit): string | undefined {
  const where = locator?.primaryKey && whereOf(locator.primaryKey, Object.keys(locator.primaryKey));
  const place = locator && { catalog: locator.catalogId, dataset: locator.dataset };
  if (place && where) return trailHref([{ place, where }]);
  return (
    safeLink(source_url ?? '') ??
    safeLink(url ?? '') ??
    (place ? screenHref('dataset', place) : undefined)
  );
}

/**
 * Asks each publisher's own row search, once for each question. One that fails is reported, and never counted
 * as empty.
 */
export function useRowHits(shelves: Shelf[], query: string, opts: { regexEnabled?: boolean } = {}) {
  const regexEnabled = Boolean(opts.regexEnabled);
  const [inside, setInside] = useState<Inside>({});
  const turn = useRef<AbortController | null>(null);
  const asked = useRef(new Set<string>());
  const names = shelves.map((shelf) => shelf.id).join();
  const look = useCallback(
    async (id: string) => {
      const { signal } = turn.current!;
      setInside((now) => ({ ...now, [id]: 'looking' }));
      let found: Found | 'failed';
      try {
        const params = new URLSearchParams({
          catalogId: id,
          q: query,
          limit: String(most),
          ...(regexEnabled ? { searchMode: 'regex', regex: query.slice(0, 128) } : {}),
        });
        found = await request<Found>(
          `/api/search?${params.toString()}`,
          signal,
          undefined,
          undefined,
          patience,
        );
        if (!Array.isArray(found.results)) found = 'failed';
      } catch {
        found = 'failed';
      }
      if (!signal.aborted) setInside((now) => ({ ...now, [id]: found }));
    },
    [query, regexEnabled],
  );
  useEffect(() => {
    const abort = new AbortController();
    turn.current = abort;
    asked.current = new Set();
    setInside({});
    return () => abort.abort();
  }, [query, regexEnabled]);
  /* Catalogs open one after another, and a search that is already running goes on when the next one opens. */
  useEffect(() => {
    if (!query) return;
    for (const id of names.split(',').filter((name) => name && !asked.current.has(name))) {
      asked.current.add(id);
      void look(id);
    }
  }, [names, query, look]);
  const shown = Object.fromEntries(
    shelves.flatMap(({ id }) => (inside[id] ? [[id, inside[id]]] : [])),
  );
  return { inside: shown, look };
}

function isHitVisibleInMode(hit: Hit, citizenMode: boolean, showUnverifiedLeads: boolean): boolean {
  if (!hit.provenance) return true;
  return shouldShowProvenanceBadge(resolveProvenanceBadge(hit.provenance, { citizenMode }), {
    citizenMode,
    showUnverifiedLeads,
  });
}

export const hitsIn = (
  inside: Inside,
  opts: { citizenMode?: boolean; showUnverifiedLeads?: boolean } = {},
): number => {
  const citizenMode = Boolean(opts.citizenMode);
  const showUnverifiedLeads = Boolean(opts.showUnverifiedLeads);
  return Object.values(inside).reduce(
    (sum, found) =>
      sum +
      (typeof found === 'object'
        ? (found.results ?? []).filter((hit) =>
            isHitVisibleInMode(hit, citizenMode, showUnverifiedLeads),
          ).length
        : 0),
    0,
  );
};

type Props = {
  shelves: Shelf[];
  inside: Inside;
  query: string;
  /** What each dataset is called, by catalog and short name. */
  titles: Map<string, string>;
  /** Catalogs that answered but have no row search, so their rows went unread. */
  unread: string[];
  onLook: (id: string) => void;
  onPickQuery?: (nextQuery: string) => void;
  showDidYouMean?: boolean;
  regexEnabled?: boolean;
  citizenMode?: boolean;
  showUnverifiedLeads?: boolean;
};

export type FilteredGroupState = {
  hits: Hit[];
  related: RelatedChip[];
};

/**
 * Computes shelf-level unattached related chips aligned with expanded groups and active facet filters,
 * preventing duplicate inline+shelf chips when a group expands and preventing stale chips when filtered.
 */
export function computeShelfRelated(params: {
  groups: ReadonlyArray<{ key: string; catalogId: string; dataset: string; hits: readonly Hit[] }>;
  baseRelated: readonly RelatedChip[];
  expanded: Readonly<Record<string, boolean>>;
  filteredState: Readonly<Record<string, FilteredGroupState | undefined>>;
}): RelatedChip[] {
  const { groups, baseRelated, expanded, filteredState } = params;
  const visibleHits: Hit[] = [];
  const filteredGroupKeys = new Set<string>();
  const collected: RelatedChip[] = [];
  const seen = new Set<string>();
  const pushUnique = (item: RelatedChip) => {
    const dedup = JSON.stringify([
      item.locator.catalogId,
      item.locator.dataset,
      item.locator.primaryKey ?? null,
      item.title,
      item.relation,
    ]);
    if (seen.has(dedup)) return;
    seen.add(dedup);
    collected.push(item);
  };

  for (const group of groups) {
    const filtered = filteredState[group.key];
    const activeHits = filtered ? filtered.hits : group.hits;
    visibleHits.push(...(expanded[group.key] ? activeHits : activeHits.slice(0, few)));
    if (filtered) {
      filteredGroupKeys.add(group.key);
      for (const item of filtered.related) pushUnique(item);
    }
  }
  for (const item of baseRelated) {
    const anchor = item.viaAnchor;
    const anchorGroup = anchor
      ? groups.find((g) => g.catalogId === anchor.catalogId && g.dataset === anchor.dataset)
      : undefined;
    if (anchorGroup && filteredGroupKeys.has(anchorGroup.key)) continue;
    if (!anchorGroup && filteredGroupKeys.size > 0 && filteredGroupKeys.size === groups.length)
      continue;
    pushUnique(item);
  }
  return collected.filter((item) => !visibleHits.some((hit) => matchesAnchor(hit, item.viaAnchor)));
}

function List({
  catalogId,
  dataset,
  query,
  hits,
  related,
  title,
  href,
  more,
  all,
  onShowAll,
  onFilteredChange,
  regexEnabled = false,
  citizenMode = false,
  showUnverifiedLeads = false,
}: {
  catalogId: string;
  dataset: string;
  query: string;
  hits: Hit[];
  related: readonly RelatedChip[];
  title: string;
  href: string;
  more: boolean;
  all: boolean;
  onShowAll: () => void;
  onFilteredChange: (next: FilteredGroupState | undefined) => void;
  regexEnabled?: boolean;
  citizenMode?: boolean;
  showUnverifiedLeads?: boolean;
}) {
  const [filters, setFilters] = useState<Record<string, string[]>>({});
  const [filtered, setFiltered] = useState<{
    hits: Hit[];
    related: RelatedChip[];
    hasMore: boolean;
    degraded: boolean;
    skippedCatalogs: { reason?: string }[];
  }>();
  const [filtering, setFiltering] = useState(false);
  const [filterError, setFilterError] = useState('');
  const filterAbort = useRef<AbortController | null>(null);

  useEffect(() => () => filterAbort.current?.abort(), []);

  const applyFilters = useCallback(
    async (next: Record<string, string[]>) => {
      setFilters(next);
      setFilterError('');
      filterAbort.current?.abort();
      if (Object.keys(next).length === 0) {
        setFiltered(undefined);
        onFilteredChange(undefined);
        setFiltering(false);
        return;
      }
      const abort = new AbortController();
      filterAbort.current = abort;
      setFiltering(true);
      try {
        const answer = await request<Found>(
          '/api/search',
          abort.signal,
          {
            catalogId,
            dataset,
            query,
            filters: next,
            limit: most,
            ...(regexEnabled ? { searchMode: 'regex', regex: query.slice(0, 128) } : {}),
          },
          undefined,
          patience,
        );
        if (abort.signal.aborted) return;
        if (!Array.isArray(answer.results)) {
          setFilterError('Filtered rows didn’t arrive. Showing the previous results.');
          return;
        }
        const nextFiltered = {
          hits: answer.results,
          related: Array.isArray(answer.related) ? answer.related : [],
          hasMore: Boolean(answer.hasMore),
          degraded: Boolean(answer.degraded),
          skippedCatalogs: Array.isArray(answer.skippedCatalogs) ? answer.skippedCatalogs : [],
        };
        setFiltered(nextFiltered);
        onFilteredChange({ hits: nextFiltered.hits, related: nextFiltered.related });
      } catch {
        if (!abort.signal.aborted) {
          setFilterError('We couldn’t filter these rows just now. Showing the previous results.');
        }
      } finally {
        if (!abort.signal.aborted) setFiltering(false);
      }
    },
    [catalogId, dataset, query, regexEnabled, onFilteredChange],
  );

  const rawShownHits = filtered ? filtered.hits : hits;
  const shownHits = rawShownHits.filter((hit) =>
    isHitVisibleInMode(hit, citizenMode, showUnverifiedLeads),
  );
  const activeRelated = filtered ? filtered.related : related;
  const visibleHits = all ? shownHits : shownHits.slice(0, few);
  const filteredLate = filtered ? filtered.degraded || isLate(filtered) : false;
  const filteredCut = filtered ? cutTables(filtered).length > 0 : false;
  const filteredOlder = filtered ? isOlder(filtered) : false;
  const filteredClosed = filtered ? !filteredLate && hasClosedRows(filtered) : false;
  const shownMore = filtered ? filtered.hasMore || filteredLate || filteredCut : more;
  return (
    <section style={{ marginTop: 32 }}>
      <div className="head">
        <h2 style={{ fontSize: 'var(--size-record)' }}>
          {shownMore
            ? `At least ${count(shownHits.length, 'row')}`
            : count(shownHits.length, 'row')}{' '}
          in <a href={href}>{title.trim() || dataset || 'Dataset'}</a>
        </h2>
      </div>
      {dataset && query && (
        <RowFacets
          catalogId={catalogId}
          dataset={dataset}
          query={query}
          filters={filters}
          onFiltersChange={(next) => void applyFilters(next)}
        />
      )}
      {filtering && (
        <p className="quiet small" role="status" style={{ marginTop: 8 }}>
          Updating matching rows…
        </p>
      )}
      {filterError && (
        <p className="quiet small" role="alert" style={{ marginTop: 8 }}>
          {filterError}
        </p>
      )}
      {filtered && (filteredLate || filteredCut || filteredOlder || filteredClosed) && (
        <p className="quiet small read" role="status" style={{ marginTop: 8 }}>
          {filteredLate
            ? 'Only part of the filtered search answered, so other matching rows may exist.'
            : filteredCut
              ? 'The filtered search stopped before reading every row, so other matching rows may exist.'
              : filteredOlder
                ? 'This table changed since it was prepared for search, so filtered results may be out of date.'
                : 'Some rows of this table can’t be searched here, so other matching rows may exist.'}
        </p>
      )}
      <ul className="rules begin">
        {visibleHits.map((hit, at) => {
          const to = hitHref(hit);
          const name = hit.title?.trim() || 'A row with no title';
          const badge = stageBadge(hit.stage);
          const agency = hit.agency?.trim();
          const dateLabel = formatHitDate(hit);
          const source = officialSource(hit);
          const hasSnippet = Boolean(hit.snippet && !hit.snippet.redacted && hit.snippet.text);
          const snippetRedacted = Boolean(hit.snippet?.redacted);
          const excerpt = !snippetRedacted && !hasSnippet ? hit.excerpt?.trim() : undefined;
          const anchorRelated = activeRelated.filter((item) => matchesAnchor(hit, item.viaAnchor));
          return (
            <li key={at}>
              <b>{to ? <a href={to}>{name}</a> : name}</b>
              {(badge || agency || dateLabel || hit.provenance) && (
                <div className="hit-meta">
                  {badge && (
                    <span className="hit-stage" data-tone={badge.tone}>
                      {badge.label}
                    </span>
                  )}
                  {hit.provenance && (
                    <ProvenanceBadge
                      provenance={hit.provenance}
                      citizenMode={citizenMode}
                      showUnverifiedLeads={showUnverifiedLeads}
                    />
                  )}
                  {agency && <span className="quiet small hit-agency">{agency}</span>}
                  {dateLabel && <span className="quiet small">{dateLabel}</span>}
                </div>
              )}
              {hasSnippet ? (
                <p className="read hit-excerpt">
                  <Around snippet={hit.snippet!} />
                </p>
              ) : (
                excerpt && <p className="read hit-excerpt">{excerpt}</p>
              )}
              {source && (
                <>
                  {' '}
                  <div className="hit-source-row">
                    <a className="small hit-source" href={source.href} rel="noopener noreferrer">
                      {source.label}
                    </a>
                  </div>
                </>
              )}
              <RelatedChips items={anchorRelated} />
            </li>
          );
        })}
      </ul>
      {shownHits.length > few && !all && (
        <button type="button" className="link strong" onClick={onShowAll}>
          Show all {shownHits.length}
        </button>
      )}
    </section>
  );
}

/** Rows that mention the words, kept apart from datasets that are about them. */
export function RowHits({
  shelves,
  inside,
  query,
  titles,
  unread,
  onLook,
  onPickQuery,
  showDidYouMean = true,
  regexEnabled = false,
  citizenMode = false,
  showUnverifiedLeads = false,
}: Props) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [filteredState, setFilteredState] = useState<
    Record<string, FilteredGroupState | undefined>
  >({});
  useEffect(() => {
    setExpanded({});
    setFilteredState({});
  }, [query]);
  const failed = shelves.filter((shelf) => inside[shelf.id] === 'failed');
  const looking = shelves.filter((shelf) => inside[shelf.id] === 'looking');
  const read = shelves.filter((shelf) => typeof inside[shelf.id] === 'object');
  const late = read.filter((shelf) => isLate(inside[shelf.id] as Found));
  const closed = read.filter(
    (shelf) => !late.includes(shelf) && hasClosedRows(inside[shelf.id] as Found),
  );
  const dated = read.filter((shelf) => isOlder(inside[shelf.id] as Found));
  const cut = read.filter((shelf) => cutTables(inside[shelf.id] as Found).length > 0);
  const empty = read.filter(
    (shelf) =>
      !(inside[shelf.id] as Found).results?.length && !late.includes(shelf) && !cut.includes(shelf),
  );
  const [emptyWhole, emptyRest] = [
    empty.filter((shelf) => !closed.includes(shelf) && !dated.includes(shelf)),
    empty.filter((shelf) => closed.includes(shelf) || dated.includes(shelf)),
  ];
  const groups = read.flatMap((shelf) => {
    const { results = [], related = [], hasMore } = inside[shelf.id] as Found;
    const validRelated = Array.isArray(related) ? related : [];
    const grouped = [...Map.groupBy(results, (hit) => hit.locator?.dataset ?? '')].map(
      ([dataset, hits]) => ({
        key: `${shelf.id}/${dataset}`,
        catalogId: shelf.id,
        dataset,
        hits,
        related: validRelated,
        more: Boolean(hasMore) || late.includes(shelf) || cut.includes(shelf),
        title:
          titles.get(`${shelf.id}/${dataset}`) ?? (dataset ? columnWords(dataset) : shelf.title),
        href: dataset
          ? screenHref('dataset', { catalog: shelf.id, dataset })
          : `/find?${new URLSearchParams({ catalog: shelf.id })}`,
      }),
    );
    return grouped;
  });
  const shelfRelated = read.flatMap((shelf) => {
    const { related = [] } = inside[shelf.id] as Found;
    const baseRelated = Array.isArray(related) ? related : [];
    const shelfGroups = groups.filter((group) => group.catalogId === shelf.id);
    const unattached = computeShelfRelated({
      groups: shelfGroups,
      baseRelated,
      expanded,
      filteredState,
    });
    return unattached.length ? [{ id: shelf.id, title: shelf.title, items: unattached }] : [];
  });
  const and = (names: string[]) =>
    names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  const allTableNotices = read.flatMap((shelf) => {
    const notices = (inside[shelf.id] as Found).tableNotices;
    return Array.isArray(notices) ? notices : [];
  });
  const shelfCandors = read.flatMap((shelf) => {
    const c = (inside[shelf.id] as Found).coverageCandor;
    return c ? [c] : [];
  });
  const mergedCandor = shelfCandors.length
    ? (() => {
        let blockedTotal = 0;
        let hasBlocked = false;
        const noticeByCode = new Map<
          string,
          NonNullable<NonNullable<Found['coverageCandor']>['notices']>[number]
        >();
        let rule23Firewall: NonNullable<Found['coverageCandor']>['rule23Firewall'];
        for (const c of shelfCandors) {
          if (typeof c.blocked_excluded_count === 'number' && c.blocked_excluded_count > 0) {
            blockedTotal += c.blocked_excluded_count;
            hasBlocked = true;
          }
          for (const n of c.notices ?? []) noticeByCode.set(n.code, n);
          if (c.rule23Firewall) {
            if (!rule23Firewall || c.rule23Firewall.mode === 'campaign_opt_in') {
              rule23Firewall = c.rule23Firewall;
            }
          }
        }
        return {
          ...(hasBlocked ? { blocked_excluded_count: blockedTotal } : {}),
          ...(rule23Firewall ? { rule23Firewall } : {}),
          ...(noticeByCode.size > 0 ? { notices: [...noticeByCode.values()] } : {}),
        };
      })()
    : undefined;
  const didYouMean = read
    .map((shelf) => (inside[shelf.id] as Found).didYouMean)
    .find((item) => Boolean(item?.suggestedQuery));
  return (
    <>
      {showDidYouMean && didYouMean?.suggestedQuery && onPickQuery && (
        <p className="did-you-mean small" role="status" style={{ marginTop: 12 }}>
          Did you mean{' '}
          <button
            type="button"
            className="link strong"
            onClick={() => onPickQuery(didYouMean.suggestedQuery)}
          >
            {didYouMean.suggestedQuery}
          </button>
          ?
        </p>
      )}
      {groups.map((group) => (
        <List
          key={`${query}|${group.key}`}
          catalogId={group.catalogId}
          dataset={group.dataset}
          query={query}
          hits={group.hits}
          related={group.related}
          title={group.title}
          href={group.href}
          more={group.more}
          all={Boolean(expanded[group.key])}
          regexEnabled={regexEnabled}
          citizenMode={citizenMode}
          showUnverifiedLeads={showUnverifiedLeads}
          onShowAll={() => setExpanded((now) => ({ ...now, [group.key]: true }))}
          onFilteredChange={(next) =>
            setFilteredState((now) => {
              if (now[group.key] === next) return now;
              return { ...now, [group.key]: next };
            })
          }
        />
      ))}
      {(allTableNotices.length > 0 || mergedCandor) && (
        <CoverageCandorBanner
          {...(mergedCandor ? { coverageCandor: mergedCandor } : {})}
          {...(allTableNotices.length > 0 ? { tableNotices: allTableNotices } : {})}
        />
      )}
      {shelfRelated.map((entry) => (
        <section key={`related-${entry.id}`} style={{ marginTop: 20 }}>
          <h3 className="small quiet">Related records from {entry.title}</h3>
          <RelatedChips items={entry.items} />
        </section>
      ))}
      <div className="quiet read" style={{ marginTop: 24 }} role="status">
        {looking.length > 0 && (
          <p>Looking inside the rows of {and(looking.map(({ title }) => title))}</p>
        )}
        {emptyWhole.length > 0 && (
          <p>
            The rows of {and(emptyWhole.map(({ title }) => title))} were searched too, and none
            matches.
          </p>
        )}
        {emptyRest.length > 0 && (
          <p>
            None of the rows that can be searched in {and(emptyRest.map(({ title }) => title))}{' '}
            matches.
          </p>
        )}
        {closed.length > 0 && (
          <p>
            Some rows of {and(closed.map(({ title }) => title))} can’t be searched here, so one of
            them may still mention this.
          </p>
        )}
        {dated.length > 0 && (
          <p>
            Some tables of {and(dated.map(({ title }) => title))} have changed since they were
            prepared for search. New rows may be missing here, and a row shown here may since have
            changed.
          </p>
        )}
        {cut.map(({ id, title }) => (
          <p key={id}>
            The search stopped before it had read all it needed in {title}. Another row may mention
            this in{' '}
            {and(
              firstTables(
                cutTables(inside[id] as Found).map(
                  (name) => titles.get(`${id}/${name}`) ?? columnWords(name),
                ),
              ),
            )}
            .
          </p>
        ))}
        {late.length > 0 && (
          <p>
            Only some of the rows of {and(late.map(({ title }) => title))} were searched, because
            part of the search did not answer. Other rows there may mention this.
            <br />
            <button
              type="button"
              className="link strong"
              onClick={() => late.forEach(({ id }) => onLook(id))}
            >
              Try again
            </button>
          </p>
        )}
        {failed.length > 0 && (
          <p>
            We couldn’t look inside the rows of {and(failed.map(({ title }) => title))}, so a row
            there may still mention this.
            <br />
            <button
              type="button"
              className="link strong"
              onClick={() => failed.forEach(({ id }) => onLook(id))}
            >
              Try again
            </button>
          </p>
        )}
        {unread.length > 0 && (
          <p>
            The rows of {and(unread)} can’t be searched here, so a row there may still mention this.
          </p>
        )}
      </div>
    </>
  );
}
