import { HeadingChart } from '../../../style-guide/src/components/HeadingChart';
import { datasetHref } from '../../lib/screens/links';
import type { Filter } from '../../lib/screens/rows';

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
  const tally = filter ? counts(filter) : [];
  return (
    <div className="column-shape">
      {filter ? (
        <HeadingChart
          name={filter.column.label}
          values={filter.bins.map(({ key, label }, at) => ({ key, label, n: tally[at]! }))}
          range={filter.shape === 'bars' ? { low: filter.low, high: filter.high } : undefined}
          picked={picked}
          onPick={onPick}
          room={room}
        />
      ) : (
        <p>{says}</p>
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
