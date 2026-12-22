import { useCallback, useEffect, useState } from 'react';
import type { CatalogFile, Entry } from '../data/types';
import { search, words, type Match } from '../data/search';
import { count } from '../data/words';
import { Looked, type Look } from './Looked';
import { SearchBox } from './SearchBox';

export type Place = { publisher: string; file: string; datasets: number; fallback?: string };
type Props = { places: Place[]; start: string; links: Record<string, string>; fixed?: boolean };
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
  const at = sharedStart(entry.title, others);
  const long = entry.title.length > 160 ? ' very' : '';
  const title = at ? <><span className="same">{entry.title.slice(0, at)}</span>{entry.title.slice(at)}</> : <Marked text={entry.title} query={query} />;
  return (
    <li className="answer">
      <div>
        <h2 className={`title${long}`}>{href ? <a href={href}>{title}</a> : title}</h2>
        <p style={{ marginTop: 6 }}>{entry.row?.toLowerCase().includes(entry.title.slice(0, 40).toLowerCase()) ? <span className="quiet">The description repeats the title.</span> : entry.row ? <Marked text={entry.row} query={query} /> : <span className="quiet">The publisher has not described this data.</span>}</p>
      </div>
      <div className="why quiet">
        <p>From {entry.publisher}</p>
        <p>{entry.columns.length ? count(entry.columns.length, 'column') : 'Columns not listed'}{entry.joins > 0 && `, connects to ${count(entry.joins, 'dataset')}`}</p>
        {match.why && <p>{match.why}</p>}
      </div>
    </li>
  );
}

/** Finished with nothing, and not finished, are two different answers. They never share a heading, a line or a button. */
export function SearchScreen({ places, start, links, fixed = false }: Props) {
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

  const looks: Look[] = places.map((place) => {
    const answer = found[place.publisher];
    return { publisher: place.publisher, datasets: place.datasets, state: answer === undefined ? 'looking' : answer === 'failed' ? 'failed' : 'done' };
  });
  const entries = Object.values(found).flatMap((answer) => (answer === 'failed' ? [] : answer));
  const matches = search(entries, query);
  const looking = looks.some((look) => look.state === 'looking');
  const missing = looks.filter((look) => look.state === 'failed');
  const total = places.reduce((sum, place) => sum + place.datasets, 0);
  const names = missing.map((look) => look.publisher).join(' and ');
  const retry = () => { for (const place of places) if (found[place.publisher] === 'failed') void ask(place, place.fallback ?? place.file); };
  const near = matches.length || looking || missing.length ? [] : words(query).map((word) => ({ word, n: search(entries, word).length })).filter((item) => item.n > 0);

  return (
    <>
      <SearchBox key={query} start={query} onSearch={(next) => { setQuery(next); setShown(page); if (!fixed) history.replaceState(null, '', `?q=${encodeURIComponent(next)}`); }} />
      <Looked looks={looks} />
      <div role="status" style={{ marginTop: 24 }}>
        {looking ? <h1 className="long">Looking for “{query}”</h1>
          : matches.length > 0 ? <h1 className="long">{count(matches.length, 'dataset')} for “{query}”{missing.length > 0 && ' so far'}</h1>
            : missing.length > 0 ? <h1 className="long">We couldn’t finish looking for “{query}”</h1>
              : query ? <h1 className="long">No dataset matches “{query}”</h1> : <h1 className="long">What are you looking for?</h1>}
      </div>

      {!looking && missing.length > 0 && (
        <div className="outcome" style={{ borderTop: 0, paddingTop: 12, paddingBottom: 24 }}>
          <p>{names} did not answer, so {count(missing.reduce((sum, look) => sum + (look.datasets ?? 0), 0), 'dataset')} went unread. {matches.length === 0 && 'What you want may be there.'}</p>
          <div className="actions"><button type="button" className="main" onClick={retry}>Try {names} again</button></div>
        </div>
      )}
      {!looking && missing.length === 0 && matches.length === 0 && query && (
        <div className="outcome" style={{ borderTop: 0, paddingTop: 12 }}>
          <p>We read the title, row meaning and column names of all {total} datasets. {near.length > 0 ? 'Fewer words find more:' : 'Try a broader word, or start from something the data would mention, such as a bill or an agency.'}</p>
          {near.length > 0 && <div className="actions">{near.map((item) => <button key={item.word} type="button" className="link strong" onClick={() => setQuery(item.word)}>{item.word} ({item.n})</button>)}</div>}
        </div>
      )}
      {matches.length > 0 && (
        <>
          <ol style={{ borderTop: 'var(--line-begin)', marginTop: 16 }}>
            {matches.slice(0, shown).map((match) => <Answer key={match.entry.id} match={match} query={query} others={matches.map((item) => item.entry.title)} href={links[match.entry.id]} />)}
          </ol>
          {matches.length > shown && <button type="button" className="link strong" style={{ marginTop: 12 }} onClick={() => setShown(shown + page)}>Show {Math.min(page, matches.length - shown)} more</button>}
        </>
      )}
    </>
  );
}
