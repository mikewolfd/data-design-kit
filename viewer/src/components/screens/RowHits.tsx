import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { request } from '../../lib/client';
import { safeLink } from '../../lib/display';
import { whereOf, trailHref } from '../../lib/screens/follow';
import { screenHref } from '../../lib/screens/links';
import { columnWords, count, firstTables } from '../../lib/screens/names';
import type { Row } from '../../lib/screens/rows';
import { trackResultClick } from '../../lib/telemetry';
import { RowFacets } from './RowFacets';
import type { Shelf } from './SearchScreen';

type Span = [number, number] | { start: number; end: number };
export type Hit = {
  title?: string;
  publication_date?: string;
  url?: string;
  source_url?: string;
  snippet?: { text?: string; spans?: Span[]; highlights?: Span[]; redacted?: boolean };
  locator?: { catalogId: string; dataset: string; primaryKey?: Row };
};
type Found = {
  results?: Hit[];
  hasMore?: boolean;
  degraded?: boolean;
  /** Parts of the catalog the search did not get an answer from. */
  skippedCatalogs?: { reason?: string }[];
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
export function useRowHits(shelves: Shelf[], query: string) {
  const [state, setState] = useState<{ forQuery: string; map: Inside }>({
    forQuery: query,
    map: {},
  });
  const turn = useRef<AbortController | null>(null);
  const asked = useRef(new Set<string>());
  const names = shelves.map((shelf) => shelf.id).join();
  const look = useCallback(
    async (id: string) => {
      const { signal } = turn.current!;
      setState((now) => ({
        forQuery: query,
        map: { ...(now.forQuery === query ? now.map : {}), [id]: 'looking' },
      }));
      let found: Found | 'failed';
      try {
        found = await request<Found>(
          `/api/search?${new URLSearchParams({ catalogId: id, q: query, limit: String(most) })}`,
          signal,
          undefined,
          undefined,
          patience,
        );
        if (!Array.isArray(found.results)) found = 'failed';
      } catch {
        found = 'failed';
      }
      if (!signal.aborted)
        setState((now) => ({
          forQuery: query,
          map: { ...(now.forQuery === query ? now.map : {}), [id]: found },
        }));
    },
    [query],
  );
  useEffect(() => {
    const abort = new AbortController();
    turn.current = abort;
    asked.current = new Set();
    setState({ forQuery: query, map: {} });
    return () => abort.abort();
  }, [query]);
  /* Catalogs open one after another, and a search that is already running goes on when the next one opens. */
  useEffect(() => {
    if (!query) return;
    for (const id of names.split(',').filter((name) => name && !asked.current.has(name))) {
      asked.current.add(id);
      void look(id);
    }
  }, [names, query, look]);
  const inside = state.forQuery === query ? state.map : {};
  const shown = Object.fromEntries(
    shelves.flatMap(({ id }) => (inside[id] ? [[id, inside[id]]] : [])),
  );
  return { inside: shown, look };
}

export const hitsIn = (inside: Inside): number =>
  Object.values(inside).reduce(
    (sum, found) => sum + (typeof found === 'object' ? (found.results?.length ?? 0) : 0),
    0,
  );

type Props = {
  shelves: Shelf[];
  inside: Inside;
  query: string;
  /** What each dataset is called, by catalog and short name. */
  titles: Map<string, string>;
  /** Catalogs that answered but have no row search, so their rows went unread. */
  unread: string[];
  onLook: (id: string) => void;
  /** Ephemeral search correlation ID linking settled search to clicked rows/datasets. */
  searchId?: string | undefined;
  /** Flushes the settled search beacon if the user clicks before slow row searches finish. */
  onBeforeClick?: (() => void) | undefined;
};

function List({
  catalogId,
  dataset,
  query,
  hits,
  title,
  href,
  more,
  groupRank,
  searchId,
  onBeforeClick,
}: {
  catalogId: string;
  dataset: string;
  query: string;
  hits: Hit[];
  title: string;
  href: string;
  more: boolean;
  groupRank: number;
  searchId?: string | undefined;
  onBeforeClick?: (() => void) | undefined;
}) {
  const [all, setAll] = useState(false);
  const [filters, setFilters] = useState<Record<string, string[]>>({});
  const [filtered, setFiltered] = useState<{
    hits: Hit[];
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
          { catalogId, dataset, query, filters: next, limit: most },
          undefined,
          patience,
        );
        if (abort.signal.aborted) return;
        if (!Array.isArray(answer.results)) {
          setFilterError('Filtered rows didn’t arrive. Showing the previous results.');
          return;
        }
        setFiltered({
          hits: answer.results,
          hasMore: Boolean(answer.hasMore),
          degraded: Boolean(answer.degraded),
          skippedCatalogs: Array.isArray(answer.skippedCatalogs) ? answer.skippedCatalogs : [],
        });
      } catch {
        if (!abort.signal.aborted) {
          setFilterError('We couldn’t filter these rows just now. Showing the previous results.');
        }
      } finally {
        if (!abort.signal.aborted) setFiltering(false);
      }
    },
    [catalogId, dataset, query],
  );

  const shownHits = filtered ? filtered.hits : hits;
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
          in{' '}
          <a
            href={href}
            onClick={() => {
              if (!searchId) return;
              onBeforeClick?.();
              trackResultClick({
                searchId,
                itemId: dataset ? `${catalogId}/${dataset}` : catalogId,
                resultKind: 'dataset',
                rank: groupRank,
              });
            }}
          >
            {title}
          </a>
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
        {(all ? shownHits : shownHits.slice(0, few)).map((hit, at) => {
          const to = hitHref(hit);
          const name = hit.title?.trim() || 'A row with no title';
          return (
            <li key={at}>
              <b>
                {to ? (
                  <a
                    href={to}
                    onClick={() => {
                      if (!searchId) return;
                      onBeforeClick?.();
                      const hitItem = hit.locator
                        ? `${hit.locator.catalogId}/${hit.locator.dataset}`
                        : dataset
                          ? `${catalogId}/${dataset}`
                          : catalogId;
                      trackResultClick({
                        searchId,
                        itemId: hitItem,
                        resultKind: 'row',
                        rank: at + 1,
                      });
                    }}
                  >
                    {name}
                  </a>
                ) : (
                  name
                )}
              </b>
              {hit.publication_date && (
                <span className="quiet"> {hit.publication_date.slice(0, 10)}</span>
              )}
              {hit.snippet && !hit.snippet.redacted && hit.snippet.text && (
                <p className="read">
                  <Around snippet={hit.snippet} />
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {shownHits.length > few && !all && (
        <button type="button" className="link strong" onClick={() => setAll(true)}>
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
  searchId,
  onBeforeClick,
}: Props) {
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
    const { results = [], hasMore } = inside[shelf.id] as Found;
    return [...Map.groupBy(results, (hit) => hit.locator?.dataset ?? '')].map(
      ([dataset, hits]) => ({
        key: `${shelf.id}/${dataset}`,
        catalogId: shelf.id,
        dataset,
        hits,
        more: Boolean(hasMore) || late.includes(shelf) || cut.includes(shelf),
        title:
          titles.get(`${shelf.id}/${dataset}`) ?? (dataset ? columnWords(dataset) : shelf.title),
        href: dataset
          ? screenHref('dataset', { catalog: shelf.id, dataset })
          : `/find?${new URLSearchParams({ catalog: shelf.id })}`,
      }),
    );
  });
  const and = (names: string[]) =>
    names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return (
    <>
      {groups.map((group, groupIndex) => (
        <List
          key={`${query}|${group.key}`}
          catalogId={group.catalogId}
          dataset={group.dataset}
          query={query}
          hits={group.hits}
          title={group.title}
          href={group.href}
          more={group.more}
          groupRank={groupIndex + 1}
          searchId={searchId}
          onBeforeClick={onBeforeClick}
        />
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
