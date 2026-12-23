import { useCallback, useEffect, useState } from 'react';
import type { CatalogFile, Entry } from '../data/types';
import { named as isNamed, search, words, type Match } from '../data/search';
import { count } from '../data/words';
import { madeBy } from '../data/made';
import { billIn } from '../data/bills';
import { Looked, type Look } from './Looked';
import { SearchBox } from './SearchBox';

export type Place = { publisher: string; file: string; datasets: number; fallback?: string };
type Rows = { dataset: string; href: string; file: string; note: string };
type RowHit = { text: string; says: string; href: string };
type Props = { rows?: Rows; places: Place[]; start: string; links: Record<string, string>; fixed?: boolean; /** Holds only the datasets that match `start`, so any other search goes to the full page. */ sample?: boolean };
const page = 10;

function Marked({ text, query }: { text: string; query: string }) {
  const wanted = words(query).filter((word) => word.length > 2);
  if (!wanted.length) return text;
  const parts = text.split(new RegExp(`(\\b(?:${wanted.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\w*)`, 'gi'));
  return parts.map((part, index) => (index % 2 ? <mark key={index}>{part}</mark> : part));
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

function Answer({ match, query, href, others }: { match: Match; query: string; href: string | undefined; others: string[] }) {
  const { entry } = match;
  const made = madeBy(entry);
  const at = sharedStart(entry.title, others);
  const long = entry.title.length > 160 ? ' very' : '';
  const title = at ? <><span className="same">{entry.title.slice(0, at)}</span>{entry.title.slice(at)}</> : <Marked text={entry.title} query={query} />;
  return (
    <li className="answer">
      <div>
        <h2 className={`title${long}`}>{href ? <a href={href}>{title}</a> : title}</h2>
        <p style={{ marginTop: 6 }}>{entry.row?.toLowerCase().includes(entry.title.slice(0, 40).toLowerCase()) ? <span className="quiet">The description repeats the title.</span> : entry.row ? <Marked text={entry.row} query={query} /> : <span className="quiet">The publisher has not described this data.</span>}</p>
        {made.warn && <p className="made-warn"><svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.4"><path d="M12 3 2.5 20.5h19zM12 9.5v5M12 17v1.6" /></svg><b>{made.says}</b></p>}
      </div>
      <div className="why quiet">
        {made.stated && !made.warn && <p>{made.says}</p>}
        {made.also && <p>{made.also}</p>}
        <p>From {entry.publisher}</p>
        <p>{entry.columns.length ? count(entry.columns.length, 'column') : 'Columns not listed'}{entry.joins > 0 && `, connects to ${count(entry.joins, 'dataset')}`}</p>
        {match.why && <p>{match.why}</p>}
      </div>
    </li>
  );
}

/** Rows that mention the words, kept apart from datasets that are about them. */
function Inside({ rows, hits, query, bill }: { rows: Rows; hits: RowHit[]; query: string; bill: string | undefined }) {
  const [all, setAll] = useState(false);
  return (
    <section style={{ marginTop: 32 }}>
      <div className="head"><h2 style={{ fontSize: 'var(--size-record)' }}>{count(hits.length, 'row')} in <a href={rows.href}>{rows.dataset}</a></h2>{bill && <a className="link strong" href={`follow.html?bill=${encodeURIComponent(bill)}`}>Follow {bill}</a>}</div>
      <ul className="rules begin">{hits.slice(0, all ? hits.length : 5).map((hit) => <li key={hit.href}><a href={hit.href}><b>{bill ? hit.text : <Marked text={hit.text} query={query} />}</b></a><br /><span className="quiet">{hit.says}</span></li>)}</ul>
      {hits.length > 5 && !all && <button type="button" className="link strong" onClick={() => setAll(true)}>Show all {hits.length}</button>}
    </section>
  );
}

/** Finished with nothing, and not finished, are two different answers. They never share a heading, a line or a button. */
export function SearchScreen({ places, start, links, rows, fixed = false, sample = false }: Props) {
  const [lines, setLines] = useState<RowHit[] | 'failed'>([]);
  const [query, setQuery] = useState(start);
  const [shown, setShown] = useState(page);
  const [found, setFound] = useState<Record<string, Entry[] | 'failed'>>({});

  const ask = useCallback(async (place: Place, file: string) => {
    setFound((now) => { const next = { ...now }; delete next[place.publisher]; return next; });
    let answer: Entry[] | 'failed' = 'failed';
    try {
      const response = await fetch(file, { signal: AbortSignal.timeout(10_000) });
      if (response.ok) answer = ((await response.json()) as CatalogFile).entries;
    } catch { /* reported below as not finished */ }
    setFound((now) => ({ ...now, [place.publisher]: answer }));
  }, []);

  useEffect(() => {
    for (const place of places) void ask(place, place.file);
    if (fixed) return;
    let typed = new URLSearchParams(location.search).get('q');
    try { typed ??= sessionStorage.getItem('ddk-query'); sessionStorage.removeItem('ddk-query'); } catch { /* storage may be off */ }
    if (typed) setQuery(typed);
  }, [ask, fixed, places]);

  useEffect(() => {
    if (!rows) return;
    fetch(rows.file, { signal: AbortSignal.timeout(10_000) }).then((answer) => (answer.ok ? answer.json() : Promise.reject(new Error('no rows')))).then((all: RowHit[]) => setLines(all), () => setLines('failed'));
  }, [rows]);
  const wanted = words(query);
  const named = billIn(query);
  const inside = lines === 'failed' || !wanted.length ? [] : lines.filter((line) => { const text = `${line.text} ${line.says}`.toLowerCase(); return named ? named.bill !== undefined && line.text.startsWith(`${named.bill},`) : wanted.every((word) => text.includes(word)); });

  const looks: Look[] = places.map((place) => {
    const answer = found[place.publisher];
    return { publisher: place.publisher, datasets: place.datasets, state: answer === undefined ? 'looking' : answer === 'failed' ? 'failed' : 'done' };
  });
  const entries = Object.values(found).flatMap((answer) => (answer === 'failed' ? [] : answer));
  const matches = search(entries, query);
  /* Records of how other data was collected or matched wait below the rest, unless their title is what was asked for. */
  const behind = matches.filter((match) => match.entry.role === 'evidence' && !isNamed(match.entry, query));
  const front = behind.length === matches.length ? matches : matches.filter((match) => !behind.includes(match));
  const folded = front.length === matches.length ? [] : behind;
  const answer = (match: Match) => <Answer key={match.entry.id} match={match} query={query} others={matches.map((item) => item.entry.title)} href={links[match.entry.id]} />;
  const looking = looks.some((look) => look.state === 'looking');
  const missing = looks.filter((look) => look.state === 'failed');
  const total = places.reduce((sum, place) => sum + place.datasets, 0);
  const names = missing.map((look) => look.publisher).join(' and ');
  const retry = () => { for (const place of places) if (found[place.publisher] === 'failed') void ask(place, place.fallback ?? place.file); };
  const near = matches.length || looking || missing.length ? [] : words(query).map((word) => ({ word, n: search(entries, word).length })).filter((item) => item.n > 0);

  return (
    <>
      <SearchBox key={query} start={query} {...(sample ? {} : { onSearch: (next: string) => { setQuery(next); setShown(page); if (!fixed) history.replaceState(null, '', `?q=${encodeURIComponent(next)}`); } })} />
      <Looked looks={looks} />
      <div role="status" style={{ marginTop: 24 }}>
        {looking ? <h1 className="long">Looking for “{query}”</h1>
          : matches.length > 0 ? <h1 className="long">{count(matches.length, 'dataset')} for “{query}”{missing.length > 0 && ' so far'}</h1>
            : missing.length > 0 ? <h1 className="long">We couldn’t finish looking for “{query}”</h1>
              : named?.bill ? <h1 className="long">{named.bill} is a bill, not a dataset</h1>
              : inside.length ? <h1 className="long">No dataset is about “{query}”, but {count(inside.length, 'row')} {inside.length === 1 ? 'mentions' : 'mention'} it</h1>
              : query ? <h1 className="long">No dataset matches “{query}”</h1> : <h1 className="long">What are you looking for?</h1>}
      </div>

      {!looking && missing.length > 0 && (
        <div className="outcome" style={{ borderTop: 0, paddingTop: 12, paddingBottom: 24 }}>
          <p>{names} did not answer, so {count(missing.reduce((sum, look) => sum + (look.datasets ?? 0), 0), 'dataset')} weren’t checked. {matches.length === 0 && 'What you want may be there.'}</p>
          <div className="actions"><button type="button" className="main" onClick={retry}>Try {names} again</button></div>
        </div>
      )}
      {!looking && missing.length === 0 && matches.length === 0 && query && !inside.length && (
        <div className="outcome" style={{ borderTop: 0, paddingTop: 12 }}>
          <p>We checked the title, row description and column names of all {total} datasets. {near.length > 0 ? 'Fewer words find more:' : 'Try a broader word, or start from something the data would mention, such as a bill or an agency.'}</p>
          {near.length > 0 && <div className="actions">{near.map((item) => <button key={item.word} type="button" className="link strong" onClick={() => setQuery(item.word)}>{item.word} ({item.n})</button>)}</div>}
        </div>
      )}
      {rows && !looking && query && inside.length > 0 && !matches.length && <Inside rows={rows} hits={inside} query={query} bill={named?.bill} />}
      {matches.length > 0 && (
        <>
          <ol style={{ borderTop: 'var(--line-begin)', marginTop: 16 }}>
            {front.slice(0, shown).map(answer)}
          </ol>
          {front.length > shown && <button type="button" className="link strong" style={{ marginTop: 12 }} onClick={() => setShown(shown + page)}>Show {Math.min(page, front.length - shown)} more</button>}
          {folded.length > 0 && <details className="more behind"><summary>{folded.length} of the {matches.length} {folded.length === 1 ? 'shows' : 'show'} how other data was collected or matched</summary><ol>{folded.map(answer)}</ol></details>}
        </>
      )}
      {rows && !looking && query && inside.length > 0 && matches.length > 0 && <Inside rows={rows} hits={inside} query={query} bill={named?.bill} />}
      {rows && !looking && query && <p className="quiet read" style={{ marginTop: 24 }}>{lines === 'failed' ? <>We couldn’t look inside {rows.dataset}, so a row there may still mention this.</> : <>{rows.note}</>}</p>}
    </>
  );
}
