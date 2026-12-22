import { useMemo, useState } from 'react';
import { trail } from '../../../style-guide/src/data/graph';
import { Strand, type Node } from '../../../style-guide/src/components/Strand';
import { useEarly } from '../../../style-guide/src/components/useEarly';
import type { StatedJoin } from '../../lib/screens/compact';
import { datasetHref } from '../../lib/screens/links';
import { columnWords } from '../../lib/screens/names';

export type Name = { id: string; title: string; publisher: string };
type Props = { names: Name[]; joins: StatedJoin[]; from: string; to: string; silent: string[] };

function Pick({
  id,
  label,
  value,
  names,
  onPick,
}: {
  id: string;
  label: string;
  value: string;
  names: Name[];
  onPick: (id: string) => void;
}) {
  const field = useEarly<HTMLSelectElement>(value, onPick);
  const publishers = [...new Set(names.map((name) => name.publisher))];
  return (
    <div>
      <label htmlFor={id} style={{ display: 'block', fontWeight: 600, marginBottom: 6 }}>
        {label}
      </label>
      <select
        ref={field}
        id={id}
        className="pick"
        defaultValue={value}
        onChange={(event) => onPick(event.target.value)}
      >
        {publishers.map((publisher) => (
          <optgroup key={publisher} label={publisher}>
            {names
              .filter((name) => name.publisher === publisher)
              .map((name) => (
                <option key={name.id} value={name.id}>
                  {name.title.length > 90 ? `${name.title.slice(0, 90)}…` : name.title}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
    </div>
  );
}

/** Answers "how do I get from this data to that data" using only joins the publishers have stated. */
export function TrailFinder({ names, joins, from: startFrom, to: startTo, silent }: Props) {
  const [from, setFrom] = useState(startFrom);
  const [to, setTo] = useState(startTo);
  const name = useMemo(() => new Map(names.map((item) => [item.id, item])), [names]);
  const stops = useMemo(() => trail(joins, from, to), [joins, from, to]);
  const title = (id: string) => name.get(id)?.title ?? id;
  const thing = (list: string, columns: string[]) =>
    joins.find((join) => join.to === list && join.toColumns.join() === columns.join())?.thing ??
    columns.map(columnWords).join(' and ');
  const nodes: Node[] = stops
    ? stops.map((stop, index) => ({
        title: title(stop.id),
        says: name.get(stop.id)?.publisher ?? '',
        href: datasetHref(stop.id),
        ...(index === 0 ? { here: true } : {}),
        ...(stop.via ? { tie: `same ${thing(stop.via.list, stop.via.listColumns)}` } : {}),
      }))
    : [
        { title: title(from), says: name.get(from)?.publisher ?? '', here: true },
        {
          tie: silent.length ? 'not known' : 'nothing shared',
          stop: true,
          title: title(to),
          says: name.get(to)?.publisher ?? '',
        },
      ];
  const joined = stops ? stops.length - 1 : 0;
  return (
    <>
      <div className="two" style={{ gap: '16px 40px', marginBottom: 24 }}>
        <Pick id="trail-from" label="From" value={from} names={names} onPick={setFrom} />
        <Pick id="trail-to" label="To" value={to} names={names} onPick={setTo} />
      </div>
      <p role="status" style={{ fontSize: 'var(--size-lead)', marginBottom: 20 }}>
        {from === to ? (
          'These are the same dataset.'
        ) : stops ? (
          <>
            You can get there in <b>{joined === 1 ? 'one step' : `${joined} steps`}</b>.
          </>
        ) : silent.length ? (
          `We couldn’t finish looking. ${silent.join(' and ')} did not answer, and a way may run through there.`
        ) : (
          'No publisher has stated a way between these two.'
        )}
      </p>
      <Strand nodes={nodes} label="Steps between the two datasets" />
      {stops && joined > 0 && (
        <details className="more" style={{ marginTop: 12 }}>
          <summary>Columns to match at each step</summary>
          <ul className="rules begin">
            {stops.slice(1).map((stop, index) => (
              <li key={stop.id}>
                {title(stops[index]?.id ?? '')}: {stop.via?.mine.map(columnWords).join(' and ')}{' '}
                <span className="quiet">({stop.via?.mine.join(', ')})</span>
                <br />
                {title(stop.id)}: {stop.via?.theirs.map(columnWords).join(' and ')}{' '}
                <span className="quiet">({stop.via?.theirs.join(', ')})</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
