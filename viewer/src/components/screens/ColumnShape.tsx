import { useState } from 'react';
import type { CSSProperties } from 'react';
import { datasetHref } from '../../lib/screens/links';
import { count } from '../../lib/screens/names';
import type { Bin, Filter } from '../../lib/screens/rows';

type Drawn = {
  filter: Filter;
  counts: number[];
  picked: string | undefined;
  onPick: (key: string) => void;
  /** The lines a heading has room for before the rest wait behind a button. */
  room: number;
};
function Bars({ filter, counts, picked, onPick }: Drawn) {
  const top = Math.max(...counts, 1);
  return (
    <div className="bars" style={{ '--n': filter.bins.length } as CSSProperties}>
      {filter.bins.map((bin, at) => (
        <button
          key={bin.key}
          type="button"
          aria-pressed={picked === bin.key}
          disabled={!counts[at] && picked !== bin.key}
          title={`${bin.label}: ${count(counts[at]!, 'row')}`}
          aria-label={`${bin.label}, ${count(counts[at]!, 'row')}`}
          className={picked !== undefined && picked !== bin.key ? 'off' : ''}
          onClick={() => onPick(bin.key)}
        >
          <i style={{ '--h': `${(counts[at]! / top) * 100}%` } as CSSProperties} />
        </button>
      ))}
    </div>
  );
}

function Choices({ filter, counts, picked, onPick, room }: Drawn) {
  const [all, setAll] = useState(false);
  const top = Math.max(...counts, 1);
  const few = filter.bins.length > room ? room - 1 : room;
  /* The chosen one stays in sight, so it can be let go where it was taken. */
  const seen = (bin: Bin, at: number) => all || at < few || bin.key === picked;
  return (
    <div className="choices">
      {filter.bins.map(
        (bin, at) =>
          seen(bin, at) && (
            <button
              key={bin.key}
              type="button"
              title={bin.label}
              aria-pressed={picked === bin.key}
              className={picked !== undefined && picked !== bin.key ? 'off' : ''}
              onClick={() => onPick(bin.key)}
            >
              <span>{bin.label}</span>
              <span>{counts[at]}</span>
              <i style={{ '--w': `${(counts[at]! / top) * 100}%` } as CSSProperties} />
            </button>
          ),
      )}
      {filter.bins.length > room && (
        <button type="button" className="others" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `${filter.bins.length - few} more`}
        </button>
      )}
    </div>
  );
}

/** What one column holds, under its heading. Every chart is also a filter. */
export function ColumnShape({
  filter,
  says,
  counts,
  picked,
  onPick,
  room,
  leads,
  counted,
}: {
  filter: Filter | undefined;
  /** What the column holds, where no chart can say it. */
  says: string;
  counts: (filter: Filter) => number[];
  picked: string | undefined;
  onPick: (key: string) => void;
  room: number;
  /** The table that this column's values lead to. */
  leads: { title: string; key: string } | undefined;
  /** Whether a note below the table says what this column counts. */
  counted: boolean;
}) {
  const drawn = filter && { filter, counts: counts(filter), picked, onPick, room };
  return (
    <div className="column-shape">
      {!drawn ? (
        <p>{says}</p>
      ) : (
        <div role="group" aria-label={`Filter by ${drawn.filter.column.label}`}>
          {drawn.filter.shape === 'bars' ? (
            <>
              <p>
                {drawn.filter.low} to {drawn.filter.high}
              </p>
              <Bars {...drawn} />
            </>
          ) : (
            <Choices {...drawn} />
          )}
        </div>
      )}
      {leads && (
        <a href={datasetHref(leads.key)} title={`Leads to ${leads.title}`}>
          {leads.title}
        </a>
      )}
      {counted && <a href="#what-counts">What it counts</a>}
    </div>
  );
}
