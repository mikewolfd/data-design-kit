import { useState } from 'react';
import type { CSSProperties } from 'react';
import { count } from '../data/words';

export type HeadingValue = { key: string; label: string; n: number };
type Drawn = {
  values: HeadingValue[];
  picked: string | undefined;
  onPick: (key: string) => void;
};

function Bars({ values, picked, onPick }: Drawn) {
  const top = Math.max(...values.map(({ n }) => n), 1);
  return (
    <div className="bars" style={{ '--n': values.length } as CSSProperties}>
      {values.map(({ key, label, n }) => (
        <button
          key={key}
          type="button"
          aria-pressed={picked === key}
          disabled={!n && picked !== key}
          title={`${label}: ${count(n, 'row')}`}
          aria-label={`${label}, ${count(n, 'row')}`}
          className={picked !== undefined && picked !== key ? 'off' : ''}
          onClick={() => onPick(key)}
        >
          <i style={{ '--h': `${(n / top) * 100}%` } as CSSProperties} />
        </button>
      ))}
    </div>
  );
}

function Choices({ values, picked, onPick, room }: Drawn & { room: number }) {
  const [all, setAll] = useState(false);
  const top = Math.max(...values.map(({ n }) => n), 1);
  const few = values.length > room ? room - 1 : room;
  /* The chosen one stays in sight, so it can be let go where it was taken. */
  const seen = (key: string, at: number) => all || at < few || key === picked;
  return (
    <div className="choices">
      {values.map(
        ({ key, label, n }, at) =>
          seen(key, at) && (
            <button
              key={key}
              type="button"
              title={label}
              aria-pressed={picked === key}
              className={picked !== undefined && picked !== key ? 'off' : ''}
              onClick={() => onPick(key)}
            >
              <span>{label}</span>
              <span>{n}</span>
              <i style={{ '--w': `${(n / top) * 100}%` } as CSSProperties} />
            </button>
          ),
      )}
      {values.length > room && (
        <button type="button" className="others" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `${values.length - few} more`}
        </button>
      )}
    </div>
  );
}

/** The chart under a column's heading. Every bar is also a filter. The viewer's Rows page draws the same one. */
export function HeadingChart({
  name,
  range,
  room,
  ...drawn
}: Drawn & {
  name: string;
  /** Both ends of an amount or a date. Without them the values are a list. */
  range?: { low: string; high: string } | undefined;
  /** The lines a heading has room for before the rest wait behind a button. */
  room: number;
}) {
  return (
    <div role="group" aria-label={`Filter by ${name}`}>
      {range ? (
        <>
          <p>
            {range.low} to {range.high}
          </p>
          <Bars {...drawn} />
        </>
      ) : (
        <Choices {...drawn} room={room} />
      )}
    </div>
  );
}
