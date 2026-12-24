import { useEffect, useState } from 'react';
import { trail } from '../data/graph';
import type { Join } from '../data/types';
import { count } from '../data/words';

type Item = { id: string; title: string; publisher: string };
export type Shared = { name: string; whose?: string | undefined; hub: string; datasets: string[] };
type Props = {
  things: Shared[];
  names: Item[];
  joins: Join[];
  links: Record<string, string>;
  start: string[];
};
/** Results shown before a button offers the rest. */
const first = 12;
const key = (thing: Shared) => `${thing.name}|${thing.hub}`;
const a = (name: string) => `${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name}`;
const and = (list: string[]) =>
  list.length < 3 ? list.join(' and ') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;

/** "Which data has both?" Choose what the rows must mention and read which datasets carry all of it. */
export function Both({ things, names, joins, links, start }: Props) {
  const [picked, setPicked] = useState(
    start
      .map((name) => things.find((thing) => thing.name === name))
      .filter((thing) => thing !== undefined)
      .map(key),
  );
  const [all, setAll] = useState(false);
  useEffect(() => {
    const asked = new URLSearchParams(location.search).getAll('mentions');
    const known = asked.filter((item) => things.some((thing) => key(thing) === item));
    if (known.length) setPicked(known);
    // Only the address the page was opened with matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const pick = (next: string[]) => {
    const address = new URL(location.href);
    address.searchParams.delete('mentions');
    for (const item of next) address.searchParams.append('mentions', item);
    address.hash = 'both';
    history.replaceState(null, '', address);
    setPicked(next);
    setAll(false);
  };
  const chosen = things.filter((thing) => picked.includes(key(thing)));
  const has = (list: Shared[]) =>
    names.filter(
      (item) => list.length > 0 && list.every((thing) => thing.datasets.includes(item.id)),
    );
  const found = has(chosen);
  const list = all ? found : found.slice(0, first);
  const said = and(chosen.map((thing) => a(thing.name)));
  const way =
    !found.length && chosen.length === 2
      ? trail(joins, chosen[0]?.hub ?? '', chosen[1]?.hub ?? '')
      : null;
  return (
    <div className="both">
      <fieldset>
        <legend>Find datasets that include</legend>
        {things.map((thing) => {
          const on = picked.includes(key(thing));
          const left = on ? found.length : has([...chosen, thing]).length;
          return (
            <label
              key={key(thing)}
              className={!on && chosen.length && !left ? 'tick quiet' : 'tick'}
            >
              <input
                type="checkbox"
                checked={on}
                onChange={() =>
                  pick(on ? picked.filter((item) => item !== key(thing)) : [...picked, key(thing)])
                }
              />
              <span>
                {thing.name.charAt(0).toUpperCase() + thing.name.slice(1)}
                {thing.whose && <small>{thing.whose}</small>}
              </span>
              <span className="num quiet">{left}</span>
            </label>
          );
        })}
      </fieldset>
      <div>
        <p className="both-says" role="status">
          {!chosen.length ? (
            'Choose one or more on the list'
          ) : found.length ? (
            <>
              <b className="yes">{count(found.length, 'dataset')}</b>{' '}
              {found.length === 1 ? 'includes' : 'include'} {said}
            </>
          ) : (
            <>No publisher lists a dataset with {said}</>
          )}
        </p>
        {found.length > 0 && (
          <ul className="web-list">
            {list.map((item) => (
              <li key={item.id}>
                {links[item.id] ? <a href={links[item.id]}>{item.title}</a> : <b>{item.title}</b>}
                <br />
                <span className="quiet small">{item.publisher}</span>
              </li>
            ))}
          </ul>
        )}
        {list.length < found.length && (
          <button type="button" className="link strong" onClick={() => setAll(true)}>
            Show the other {found.length - list.length}
          </button>
        )}
        {chosen.length > 1 && !found.length && (
          <p className="read">
            {way ? (
              <>
                You can still bring them together, in{' '}
                {way.length - 1 === 1 ? 'one step' : `${way.length - 1} steps`}:{' '}
                {way
                  .map((stop) => names.find((item) => item.id === stop.id)?.title)
                  .join(', then ')}
                .
              </>
            ) : (
              'No publisher here lists a way to connect them either. There may be one they haven’t listed.'
            )}
          </p>
        )}
      </div>
    </div>
  );
}
