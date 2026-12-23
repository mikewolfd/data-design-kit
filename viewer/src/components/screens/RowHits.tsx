import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { request } from '../../lib/client';
import { safeLink } from '../../lib/display';
import { whereOf, trailHref } from '../../lib/screens/follow';
import { screenHref } from '../../lib/screens/links';
import { columnWords, count } from '../../lib/screens/names';
import type { Row } from '../../lib/screens/rows';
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
  /** Parts of the catalog the search did not get an answer from. */
  skippedCatalogs?: { reason?: string }[];
};
export type Inside = Record<string, Found | 'looking' | 'failed'>;

const most = 20;
const few = 5;
/** A search over a large catalog's rows can take over 15 seconds. The search service itself stops at 25. */
const patience = 30_000;
/** An index the publisher never made was not missed by this search. */
export const isPartial = (found: Found): boolean =>
  (found.skippedCatalogs ?? []).some(
    ({ reason }) => reason !== 'search_not_indexed' && reason !== 'missing_search_collection',
  );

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

/** Asks each publisher's own row search. One that fails is reported, and never counted as empty. */
export function useRowHits(shelves: Shelf[], query: string) {
  const [inside, setInside] = useState<Inside>({});
  const turn = useRef<AbortController | null>(null);
  const names = shelves.map((shelf) => shelf.id).join();
  const look = useCallback(
    async (id: string) => {
      const { signal } = turn.current!;
      setInside((now) => ({ ...now, [id]: 'looking' }));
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
      if (!signal.aborted) setInside((now) => ({ ...now, [id]: found }));
    },
    [query],
  );
  useEffect(() => {
    const abort = new AbortController();
    turn.current = abort;
    setInside({});
    if (query) for (const id of names.split(',').filter(Boolean)) void look(id);
    return () => abort.abort();
  }, [names, query, look]);
  return { inside, look };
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
};

function List({
  hits,
  title,
  href,
  more,
}: {
  hits: Hit[];
  title: string;
  href: string;
  more: boolean;
}) {
  const [all, setAll] = useState(false);
  return (
    <section style={{ marginTop: 32 }}>
      <div className="head">
        <h2 style={{ fontSize: 'var(--size-record)' }}>
          {more ? `At least ${count(hits.length, 'row')}` : count(hits.length, 'row')} in{' '}
          <a href={href}>{title}</a>
        </h2>
      </div>
      <ul className="rules begin">
        {(all ? hits : hits.slice(0, few)).map((hit, at) => {
          const to = hitHref(hit);
          const name = hit.title?.trim() || 'A row with no title';
          return (
            <li key={at}>
              <b>{to ? <a href={to}>{name}</a> : name}</b>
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
      {hits.length > few && !all && (
        <button type="button" className="link strong" onClick={() => setAll(true)}>
          Show all {hits.length}
        </button>
      )}
    </section>
  );
}

/** Rows that mention the words, kept apart from datasets that are about them. */
export function RowHits({ shelves, inside, query, titles, unread, onLook }: Props) {
  const failed = shelves.filter((shelf) => inside[shelf.id] === 'failed');
  const looking = shelves.filter((shelf) => inside[shelf.id] === 'looking');
  const read = shelves.filter((shelf) => typeof inside[shelf.id] === 'object');
  const partial = read.filter((shelf) => isPartial(inside[shelf.id] as Found));
  const empty = read.filter(
    (shelf) => !(inside[shelf.id] as Found).results?.length && !partial.includes(shelf),
  );
  const groups = read.flatMap((shelf) => {
    const { results = [], hasMore } = inside[shelf.id] as Found;
    return [...Map.groupBy(results, (hit) => hit.locator?.dataset ?? '')].map(
      ([dataset, hits]) => ({
        key: `${shelf.id}/${dataset}`,
        hits,
        more: Boolean(hasMore) || partial.includes(shelf),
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
      {groups.map((group) => (
        <List
          key={`${query}|${group.key}`}
          hits={group.hits}
          title={group.title}
          href={group.href}
          more={group.more}
        />
      ))}
      <div className="quiet read" style={{ marginTop: 24 }} role="status">
        {looking.length > 0 && (
          <p>Looking inside the rows of {and(looking.map(({ title }) => title))}</p>
        )}
        {empty.length > 0 && (
          <p>
            The rows of {and(empty.map(({ title }) => title))} were searched too, and none matches.
          </p>
        )}
        {partial.length > 0 && (
          <p>
            Only some of the rows of {and(partial.map(({ title }) => title))} were searched, because
            part of the search did not answer. Other rows there may mention this.{' '}
            <button
              type="button"
              className="link strong"
              onClick={() => partial.forEach(({ id }) => onLook(id))}
            >
              Search again
            </button>
          </p>
        )}
        {failed.length > 0 && (
          <p>
            We couldn’t look inside the rows of {and(failed.map(({ title }) => title))}, so a row
            there may still mention this.{' '}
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
            Only titles, descriptions and column names were read for {and(unread)}. A row there may
            mention this.
          </p>
        )}
      </div>
    </>
  );
}
