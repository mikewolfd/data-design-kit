import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Looked, type Look } from '../../../style-guide/src/components/Looked';
import { foldLinking } from '../../lib/linking';
import {
  marked,
  named,
  search,
  topicOf,
  triedAlone,
  type Match,
} from '../../../style-guide/src/data/search';
import { stateValue, statesIn } from '../../../style-guide/src/data/places';
import { opening } from '../../../style-guide/src/data/brand';
import { madeBy } from '../../../style-guide/src/data/made';
import {
  bestFirst,
  counted,
  linkCounts,
  type Entry,
  type LinkEnds,
} from '../../lib/screens/compact';
import { datasetHref, valueHref } from '../../lib/screens/links';
import { columnWords, count } from '../../lib/screens/names';
import { eachRow } from '../../lib/screens/plainly';
import { visit } from '../../lib/screens/place';
import type { SubjectPick } from '../../lib/screens/picks';
import {
  lookoutHref,
  lookouts,
  lookoutSays,
  namesTables,
  type Lookout,
} from '../../lib/screens/subjects';
import { searchTitle } from '../../lib/screens/titles';
import { closestSays } from '../../lib/screens/closest';
import { newSearchId, trackResultClick, trackSearch } from '../../lib/telemetry';
import { hitsIn, isLate, RowHits, useRowHits } from './RowHits';
import { useClosest } from './useClosest';
import { usePeople } from './usePeople';
import { useTitle } from './useTitle';
import { Site } from './Site';
import type { Website } from '../../domain/types';

export type Shelf = { id: string; title: string; website?: Website };
type Props = {
  shelves: Shelf[];
  /** Where to look for a subject that no table is about. */
  subjects: SubjectPick[];
  start: string;
  only?: string | undefined;
};
type Answer = { entries: Entry[]; searchable: boolean; ends?: LinkEnds };
const page = 10;

function Marked({ text, query }: { text: string; query: string }) {
  return marked(text, query).map((part, index) =>
    index % 2 ? <mark key={index}>{part}</mark> : part,
  );
}

/** Where long titles start the same way, the shared start goes quiet so the difference can be seen. */
function sharedStart(title: string, others: string[]): number {
  let longest = 0;
  for (const other of others) {
    if (other === title) continue;
    let at = 0;
    while (at < title.length && title[at] === other[at]) at += 1;
    longest = Math.max(longest, title.lastIndexOf(' ', at));
  }
  return longest >= 60 ? longest : 0;
}

function Found({
  match,
  query,
  others,
  rank,
  onSelect,
}: {
  match: Match;
  query: string;
  others: string[];
  rank: number;
  onSelect?: ((itemId: string, rank: number) => void) | undefined;
}) {
  const entry = match.entry as Entry;
  const made = madeBy(entry);
  const at = sharedStart(entry.title, others);
  const value = match.within && stateValue(match.within.state, match.within.column);
  const stateRows =
    entry.rows && value ? valueHref(entry.id, match.within!.column.column, value) : undefined;
  const title = at ? (
    <>
      <span className="same">{entry.title.slice(0, at)}</span>
      {entry.title.slice(at)}
    </>
  ) : (
    <Marked text={entry.title} query={query} />
  );
  /* Two tables can share a title, and then only the publisher tells them apart. */
  const twin = others.filter((title) => title === entry.title).length > 1;
  return (
    <li className="answer">
      <div>
        <h2 className={entry.title.length > 160 ? 'title very' : 'title'}>
          <a href={datasetHref(entry.id)} onClick={() => onSelect?.(entry.id, rank)}>
            {title}
          </a>
          {twin && <span className="same"> from {entry.publisher}</span>}
        </h2>
        <p style={{ marginTop: 6 }}>
          {entry.says ? (
            <>
              <Marked text={entry.says} query={query} />
              {entry.row && (
                <>
                  <br />
                  <span className="quiet">
                    <Marked text={eachRow(entry.row)} query={query} />
                  </span>
                </>
              )}
            </>
          ) : entry.row?.toLowerCase().includes(entry.title.slice(0, 40).toLowerCase()) &&
            entry.title.length > 40 ? (
            <span className="quiet">The description repeats the title.</span>
          ) : entry.row ? (
            <Marked text={entry.row} query={query} />
          ) : (
            <span className="quiet">The publisher has not described this data.</span>
          )}
        </p>
        {made.warn && (
          <p className="made-warn">
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              aria-hidden="true"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
            >
              <path d="M12 3 2.5 20.5h19zM12 9.5v5M12 17v1.6" />
            </svg>
            <b>{made.says}</b>
          </p>
        )}
      </div>
      <div className="why quiet">
        <p>From {entry.publisher}</p>
        {/* Rows that open and values from the original source are what people expect, so only the exceptions are said. */}
        {!entry.rows ? (
          <p>Description only, no rows here</p>
        ) : (
          entry.total && <p>{entry.total === '1' ? '1 row' : `${entry.total} rows`}</p>
        )}
        {entry.joins > 0 && <p>Connects to {count(entry.joins, 'table')}</p>}
        {made.stated && !made.warn && entry.origin !== 'publisher' && <p>{made.says}</p>}
        {made.also && <p>{made.also}</p>}
        {match.why && <p>{match.why}</p>}
        {match.within && (
          <p>
            {stateRows ? (
              <>
                <a href={stateRows} onClick={() => onSelect?.(entry.id, rank)}>
                  Look for {match.within.state.name} rows
                </a>{' '}
                in the column{' '}
              </>
            ) : (
              'Has a column for the state: '
            )}
            {columnWords(match.within.column.column)}
          </p>
        )}
      </div>
    </li>
  );
}

function List({
  matches,
  query,
  onSelect,
}: {
  matches: Match[];
  query: string;
  onSelect?: ((itemId: string, rank: number) => void) | undefined;
}) {
  const [shown, setShown] = useState(page);
  const others = matches.map((item) => item.entry.title);
  return (
    <>
      <ol style={{ borderTop: 'var(--line-begin)', marginTop: 16 }}>
        {matches.slice(0, shown).map((match, index) => (
          <Found
            key={match.entry.id}
            match={match}
            query={query}
            others={others}
            rank={index + 1}
            onSelect={onSelect}
          />
        ))}
      </ol>
      {matches.length > shown && (
        <button
          type="button"
          className="link strong"
          style={{ marginTop: 12 }}
          onClick={() => setShown(shown + page)}
        >
          Show {Math.min(page, matches.length - shown)} more
        </button>
      )}
    </>
  );
}

/** Tables that only join others wait below the rest and are counted apart. */
const folded = (list: Match[], query: string) =>
  foldLinking(
    list,
    ({ entry }) => entry as Entry,
    ({ entry }) => Boolean(query) && named(entry, query),
  );

const Lookouts = ({ items }: { items: Lookout[] }) => (
  <ul>
    {items.map((item) => (
      <li key={item.entry.id}>
        <a href={lookoutHref(item)}>{lookoutSays(item)}</a>
      </li>
    ))}
  </ul>
);

/** Earlier copies of a table are listed apart, and never counted as datasets of their own. */
const withoutCopies = (list: Match[]) => list.filter(({ entry }) => !(entry as Entry).kept);

/** Finished with nothing, and not finished, are two different answers. They never share a heading, a line or a button. */
export function SearchScreen({ shelves, subjects, start, only: startOnly }: Props) {
  const [query, setQuery] = useState(start);
  const [only, setOnly] = useState(startOnly ?? '');
  const [rowsOnly, setRowsOnly] = useState(false);
  const [found, setFound] = useState<Record<string, Answer | 'failed'>>({});
  /* Publishers answer a moment apart, and each answer reorders the list. It waits this long for all of them, so it doesn't jump under a finger. */
  const [patient, setPatient] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setPatient(false), 1500);
    return () => clearTimeout(timer);
  }, []);

  const ask = useCallback(async (shelf: Shelf) => {
    setFound((now) => {
      const next = { ...now };
      delete next[shelf.id];
      return next;
    });
    let answer: Answer | 'failed' = 'failed';
    /* Two tries, because a busy server often answers a moment later. */
    for (let turn = 0; turn < 2 && answer === 'failed'; turn += 1)
      try {
        const response = await fetch(`/api/catalogs/${encodeURIComponent(shelf.id)}/entries`, {
          signal: AbortSignal.timeout(15_000),
        });
        if (response.ok) answer = (await response.json()) as Answer;
        else if (response.status !== 503) break;
      } catch {
        break;
      }
    setFound((now) => ({ ...now, [shelf.id]: answer }));
  }, []);
  useEffect(() => {
    for (const shelf of shelves) void ask(shelf);
  }, [ask, shelves]);
  useEffect(() => {
    const back = () => {
      const at = new URLSearchParams(location.search);
      setQuery(at.get('q') ?? '');
      setOnly(at.get('catalog') ?? '');
    };
    addEventListener('popstate', back);
    return () => removeEventListener('popstate', back);
  }, []);

  const go = (nextQuery: string, nextOnly = only) => {
    setQuery(nextQuery);
    setOnly(nextOnly);
    const at = new URLSearchParams({
      ...(nextQuery ? { q: nextQuery } : {}),
      ...(nextOnly ? { catalog: nextOnly } : {}),
    });
    visit(at.size ? `?${at}` : location.pathname);
  };

  /* Words typed but not yet searched go along with the publisher. */
  const pick = (id: string) => {
    const typed = document.querySelector<HTMLInputElement>('#find')?.value.trim() ?? query;
    go(typed, id);
  };

  const asked = shelves.filter((shelf) => !only || shelf.id === only);
  const allAnswered = asked.every((shelf) => found[shelf.id] !== undefined);
  const things = useMemo(() => {
    if (query === '' || !allAnswered) return false;
    const listed = Object.entries(found).flatMap(([id, answer]) =>
      answer !== 'failed' && (!only || id === only) ? answer.entries : [],
    );
    return namesTables(query, listed, subjects).length > 0;
  }, [allAnswered, found, only, query, subjects]);
  const having = usePeople(query, things);
  const held = patient && (!having || asked.some((shelf) => found[shelf.id] === undefined));
  const answers = asked.flatMap((shelf) => {
    const answer = found[shelf.id];
    return answer && answer !== 'failed' && !held ? [answer] : [];
  });
  const looks: Look[] = asked.map((shelf) => {
    const answer = found[shelf.id];
    return answer === undefined
      ? { publisher: shelf.title, state: 'looking' }
      : answer === 'failed'
        ? { publisher: shelf.title, state: 'failed' }
        : {
            publisher: shelf.title,
            state: 'done',
            datasets: answer.entries.filter(counted).length,
            linking: answer.entries.filter((entry) => entry.linking && !entry.kept).length,
          };
  });
  /* Counted over every catalog, even when only one is searched, so this agrees with the Connections page. */
  const linked = useMemo(
    () =>
      linkCounts(
        Object.entries(found).flatMap(([id, answer]) =>
          answer !== 'failed' && answer.ends
            ? [{ id, entries: answer.entries, ...answer.ends }]
            : [],
        ),
      ),
    [found],
  );
  const entries = answers
    .flatMap((answer) => answer.entries)
    .map((entry) => ({ ...entry, joins: linked.get(entry.id) ?? entry.joins }))
    .filter((entry) => !rowsOnly || entry.rows);
  const inOrder = (list: Entry[]): Match[] =>
    [...list].sort(bestFirst).map((entry) => ({ entry, score: 0 }));
  const everything = query ? search(entries, query) : inOrder(entries);
  const { main: every, linking } = folded(everything, query);
  /* Tables that list every state say nothing about the one that was typed, so they are counted apart. */
  const inState = every.filter((match) => match.within && !(match.entry as Entry).kept);
  const matches = every.filter((match) => !match.within);
  const state = statesIn(query)
    .map(({ name }) => name)
    .join(' and ');
  const topic = topicOf(query);
  /* "Leases in Texas" asks for leases, and "Texas" for the state alone. */
  const asksMore = triedAlone(query).length > statesIn(query).length;
  const offered = withoutCopies(matches);
  /* Records of how other data was collected or matched wait below the rest, unless one was asked for by name. */
  const records = offered.filter(
    ({ entry }) => entry.role === 'evidence' && !(query && named(entry, query)),
  );
  const behind = records.length === offered.length ? [] : records;
  const main = offered.filter((match) => !behind.includes(match));
  const older = matches.filter((match) => (match.entry as Entry).kept);
  /* What each publisher would show if it were picked now. */
  const counts = useMemo(
    () =>
      new Map(
        Object.entries(found).flatMap(([id, answer]) => {
          if (answer === 'failed') return [];
          const here = answer.entries.filter((entry) => !rowsOnly || entry.rows);
          return [
            [
              id,
              withoutCopies(folded(query ? search(here, query) : inOrder(here), query).main).length,
            ] as const,
          ];
        }),
      ),
    [found, query, rowsOnly],
  );
  /* Answers that are held back are not yet an answer of nothing. */
  const looking = held || looks.some((look) => look.state === 'looking');
  const missing = asked.filter((shelf) => found[shelf.id] === 'failed');
  const names = missing.map((shelf) => shelf.title).join(' and ');
  const total = answers.reduce((sum, answer) => sum + answer.entries.filter(counted).length, 0);
  const tried =
    every.length || looking || missing.length || !query
      ? []
      : triedAlone(query).map((word) => ({ word, n: search(entries, word).length }));
  const near = tried.filter((item) => item.n > 0);
  const nowhere = tried.filter((item) => item.n === 0).map((item) => `“${item.word}”`);
  const shelf = only ? shelves.find(({ id }) => id === only) : undefined;
  const whose = shelf?.title;
  useTitle(searchTitle(query, whose));
  const from = whose ? ` from ${whose}` : '';
  const said = `${query ? ` for “${query}”` : ''}${from}`;
  const some = answers.some((answer) => answer.entries.some((entry) => entry.rows));
  const none = answers.some((answer) => answer.entries.some((entry) => !entry.rows));
  const answered = asked.filter((shelf) => found[shelf.id] && found[shelf.id] !== 'failed');
  const searchable = answered.filter((shelf) => (found[shelf.id] as Answer).searchable);
  const unread = answered
    .filter((shelf) => !(found[shelf.id] as Answer).searchable)
    .map((shelf) => shelf.title);
  const { inside, look } = useRowHits(searchable, query);
  const hits = hitsIn(inside);
  /* The rows are part of the search, so nothing is ruled out until every search inside them has ended. */
  const inRows = (now: 'looking' | 'failed') =>
    searchable.some((shelf) => inside[shelf.id] === now);
  const nothing = Boolean(query) && !looking && !missing.length && !every.length;
  const close = useClosest(entries, query, nothing);
  const elsewhere = query && !looking ? lookouts(query, entries, subjects, having ?? []) : [];
  const people = elsewhere.filter((item) => item.person);
  const naming = elsewhere.filter((item) => item.thing);
  const inTitles = elsewhere.filter((item) => !item.person && !item.thing);
  const titles = new Map(entries.map((entry) => [entry.id, entry.title]));

  const trimmedQuery = query.trim();
  const searchKey = trimmedQuery ? `${trimmedQuery}|${only}|${rowsOnly ? '1' : '0'}` : '';
  const activeSearch = useMemo(
    () =>
      searchKey
        ? {
            id: newSearchId(),
            startedAt: typeof performance !== 'undefined' ? performance.now() : 0,
          }
        : undefined,
    [searchKey],
  );
  const emittedSearchIds = useRef(new Set<string>());
  const rowsSettled = searchable.every(
    (item) => inside[item.id] !== undefined && inside[item.id] !== 'looking',
  );
  const searchSettled = Boolean(activeSearch) && !looking && rowsSettled;
  const searchDegraded =
    missing.length > 0 ||
    searchable.some((item) => {
      const state = inside[item.id];
      return (
        state === 'failed' ||
        (typeof state === 'object' && (Boolean(state.degraded) || isLate(state)))
      );
    });
  const combinedResultCount = every.length + hits;
  const searchFilters = [only ? `catalog=${only}` : '', rowsOnly ? 'rows_only=1' : '']
    .filter(Boolean)
    .join('&');
  const emitSettledSearch = useCallback(() => {
    if (!activeSearch || emittedSearchIds.current.has(activeSearch.id)) return;
    emittedSearchIds.current.add(activeSearch.id);
    const latencyMs =
      typeof performance !== 'undefined'
        ? Math.max(0, Math.round(performance.now() - activeSearch.startedAt))
        : 0;
    trackSearch({
      query: trimmedQuery,
      searchId: activeSearch.id,
      latencyMs,
      resultCount: combinedResultCount,
      status: searchDegraded ? 'degraded' : combinedResultCount === 0 ? 'zero' : 'ok',
      filters: searchFilters,
    });
  }, [activeSearch, combinedResultCount, searchDegraded, searchFilters, trimmedQuery]);
  useEffect(() => {
    if (searchSettled) emitSettledSearch();
  }, [searchSettled, emitSettledSearch]);
  const onDatasetClick = useCallback(
    (itemId: string, rank: number) => {
      if (!activeSearch) return;
      emitSettledSearch();
      trackResultClick({
        searchId: activeSearch.id,
        itemId,
        resultKind: 'dataset',
        rank,
      });
    },
    [activeSearch, emitSettledSearch],
  );

  return (
    <>
      <form
        role="search"
        action="/find"
        className="find-form"
        onSubmit={(event) => {
          event.preventDefault();
          go(String(new FormData(event.currentTarget).get('q') ?? '').trim());
        }}
      >
        <label className="field">
          <span className="sr">Find data</span>
          <input
            key={query}
            id="find"
            name="q"
            type="search"
            defaultValue={query}
            placeholder={opening.example}
            autoComplete="off"
          />
        </label>
        <button type="submit" className="main">
          Find data
        </button>
      </form>
      {shelves.length > 1 && (
        <div
          className="tags"
          role="group"
          aria-label="Whose tables to show"
          style={{ marginTop: 16 }}
        >
          {[{ id: '', title: 'All publishers' }, ...shelves].map((shelf) => (
            <button
              key={shelf.id}
              type="button"
              className="tag"
              aria-pressed={only === shelf.id}
              onClick={() => pick(shelf.id)}
            >
              {shelf.title}
              {counts.has(shelf.id) && <span className="quiet">{counts.get(shelf.id)}</span>}
            </button>
          ))}
        </div>
      )}
      {shelf?.website && <Site site={shelf.website} />}
      {/* With nothing typed, nothing was searched for, so only a catalog that is late or silent is news. */}
      {(query || looks.some((look) => look.state !== 'done')) && (
        <Looked looks={looks} brief={shelves.length > 1} />
      )}
      <div role="status" style={{ marginTop: 24 }}>
        <h1 className="long">
          {looking && !every.length ? (
            <>Looking{said}</>
          ) : inState.length > 0 && !matches.length && !asksMore ? (
            <>
              No table{from} is only about {state}, but{' '}
              {inState.length === 1 ? '1 can' : `${inState.length} can`} be narrowed to it
              {looking || missing.length > 0 ? ' so far' : ''}
            </>
          ) : every.length > 0 ? (
            <>
              {count(offered.length || matches.length || inState.length, 'table')}
              {said}
              {looking || missing.length > 0 ? ' so far' : ''}
            </>
          ) : missing.length > 0 ? (
            <>We couldn’t finish looking{said}</>
          ) : rowsOnly && total ? (
            <>No table{said || ' here'} has rows you can open</>
          ) : hits > 0 ? (
            <>
              No table{from} is about “{query}”, but{' '}
              {hits === 1 ? 'a row mentions' : 'rows mention'} it
            </>
          ) : query && inRows('looking') ? (
            <>Looking{said}</>
          ) : query && inRows('failed') ? (
            <>We couldn’t finish looking{said}</>
          ) : (
            <>
              No table{from} {query ? `matches “${query}”` : 'is listed here yet'}
            </>
          )}
        </h1>
      </div>
      <div className="actions">
        {some && none && (
          <label className="tick">
            <input
              type="checkbox"
              checked={rowsOnly}
              onChange={(event) => setRowsOnly(event.target.checked)}
            />
            <span>Only tables with rows you can open here</span>
          </label>
        )}
      </div>

      {people.length > 0 && (
        <section className="outcome" style={{ borderTop: 0, paddingTop: 12, paddingBottom: 24 }}>
          <h2 style={{ fontSize: 'var(--size-record)' }}>If you mean a person</h2>
          <Lookouts items={people} />
        </section>
      )}
      {naming.length > 0 && (
        <section className="outcome" style={{ borderTop: 0, paddingTop: 12, paddingBottom: 24 }}>
          <h2 style={{ fontSize: 'var(--size-record)' }}>Tables with rows for it</h2>
          <Lookouts items={naming} />
        </section>
      )}
      {!looking && missing.length > 0 && (
        <div className="outcome" style={{ borderTop: 0, paddingTop: 12, paddingBottom: 24 }}>
          <p>
            {names} did not answer, so {missing.length === 1 ? 'its tables' : 'their tables'}{' '}
            weren’t checked. {every.length === 0 && 'What you want may be there.'}
          </p>
          <div className="actions">
            <button
              type="button"
              className="main"
              onClick={() => {
                for (const shelf of missing) void ask(shelf);
              }}
            >
              Try {names} again
            </button>
          </div>
        </div>
      )}
      {!looking && missing.length === 0 && every.length === 0 && query && (
        <div className="outcome" style={{ borderTop: 0, paddingTop: 12 }}>
          <p>
            {total === 0
              ? 'There was no table to check'
              : `We checked the title, description and column names of ${total === 1 ? 'the one table' : `all ${total} tables`}`}
            {inRows('failed') ? ', but the search inside their rows did not finish' : ''}.{' '}
            {near.length > 0 &&
              nowhere.length > 0 &&
              `None of them mentions ${nowhere.join(' or ')}. `}
            {near.length > 0
              ? 'Fewer words find more:'
              : inRows('failed')
                ? 'You can try that part again below.'
                : total > 0 &&
                  hits === 0 &&
                  'Try a broader word, or start from something the data would mention.'}
          </p>
          {near.length > 0 && (
            <div className="actions">
              {near.map((item) => (
                <button
                  key={item.word}
                  type="button"
                  className="link strong"
                  onClick={() => go(item.word)}
                >
                  {item.word} ({item.n})
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {close && close.matches.length > 0 && (
        <section style={{ marginTop: 24 }}>
          <h2 style={{ fontSize: 'var(--size-record)' }}>The closest tables</h2>
          <p className="quiet read">{closestSays[close.by]}</p>
          <List
            key={`close|${query}|${only}|${rowsOnly}`}
            matches={close.matches}
            query={query}
            onSelect={onDatasetClick}
          />
        </section>
      )}
      {main.length > 0 && (
        <List
          key={`${query}|${only}|${rowsOnly}`}
          matches={main}
          query={query}
          onSelect={onDatasetClick}
        />
      )}
      {inState.length > 0 && (
        <section style={{ marginTop: matches.length ? 40 : 12 }}>
          {matches.length > 0 && (
            <h2 style={{ fontSize: 'var(--size-record)' }}>
              {count(inState.length, 'more table')} can be narrowed to {state}
            </h2>
          )}
          <p className="quiet read">
            Each has a column for the state. We have not checked which of them have rows for {state}
            .
          </p>
          <List
            key={`state|${query}|${only}|${rowsOnly}`}
            matches={inState}
            query={query}
            onSelect={onDatasetClick}
          />
        </section>
      )}
      {inTitles.length > 0 && (
        <section className="outcome" style={{ paddingTop: 12 }}>
          <h2 style={{ fontSize: 'var(--size-record)' }}>These tables cover many subjects</h2>
          <p>Look for “{topic}” in the titles they list:</p>
          <Lookouts items={inTitles} />
        </section>
      )}
      {behind.length > 0 && (
        <details className="more behind">
          <summary>
            {behind.length} of the {offered.length} {behind.length === 1 ? 'shows' : 'show'} how
            other data was collected or matched
          </summary>
          <List
            key={`behind|${query}|${only}|${rowsOnly}`}
            matches={behind}
            query={query}
            onSelect={onDatasetClick}
          />
        </details>
      )}
      {linking.length > 0 && (
        <details className="more behind">
          <summary>
            {linking.length === 1 ? '1 linking table' : `${linking.length} linking tables`}
          </summary>
          <p className="quiet read">
            Each row only says that one thing goes with another. The Connections page of a table
            shows what they link.
          </p>
          <List
            key={`linking|${query}|${only}|${rowsOnly}`}
            matches={linking}
            query={query}
            onSelect={onDatasetClick}
          />
        </details>
      )}
      {older.length > 0 &&
        (main.length === 0 ? (
          <List
            key={`old|${query}|${only}|${rowsOnly}`}
            matches={older}
            query={query}
            onSelect={onDatasetClick}
          />
        ) : (
          <details className="more" style={{ marginTop: 24 }}>
            <summary>{count(older.length, 'earlier or supporting table')}</summary>
            <p className="quiet read">The publisher lists these, but not as its main data.</p>
            <List
              key={`old|${query}|${only}|${rowsOnly}`}
              matches={older}
              query={query}
              onSelect={onDatasetClick}
            />
          </details>
        ))}
      {query && !looking && (
        <RowHits
          shelves={searchable}
          inside={inside}
          query={query}
          titles={titles}
          unread={unread}
          onLook={(id) => void look(id)}
          searchId={activeSearch?.id}
          onBeforeClick={emitSettledSearch}
        />
      )}
    </>
  );
}
