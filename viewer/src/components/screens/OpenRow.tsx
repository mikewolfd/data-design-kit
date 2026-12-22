import { useEffect, useState, type ReactNode, type Ref } from 'react';
import {
  blankWords,
  bytesIn,
  cell,
  groupLines,
  isGroup,
  joined,
  valueText,
  type Row,
  type RowColumn,
} from '../../lib/screens/rows';
import { count } from '../../lib/screens/names';
import { Arrow } from '../../../style-guide/src/components/Marks';

/** How much of one value, and how many values, are shown before someone asks for the rest. */
const lines = 20;
const letters = 2000;
const values = 60;

/** One value in full, with a very long one folded so the values after it can still be reached. */
function Value({ value }: { value: unknown }) {
  const [all, setAll] = useState(false);
  if (typeof value === 'string' && value.length <= letters && /^https?:\/\/\S+$/.test(value))
    return (
      <a href={value} rel="noreferrer">
        {value}
      </a>
    );
  const group = isGroup(value) && !blankWords(value);
  const parts = group ? groupLines(value) : valueText(value).split('\n');
  const text = parts.join('\n');
  const listed = Array.isArray(value) && parts.length === value.length;
  const fold = parts.length > lines + 5 ? 'lines' : text.length > letters * 1.5 ? 'letters' : '';
  const shown =
    all || !fold
      ? text
      : fold === 'lines'
        ? parts.slice(0, lines).join('\n').slice(0, letters)
        : `${text.slice(0, letters)}…`;
  const bytes = bytesIn(value);
  return (
    <>
      {bytes !== undefined && <p className="quiet">{count(bytes, 'byte')}, written as base64</p>}
      {group ? <pre>{shown}</pre> : shown}
      {fold && (
        <button
          type="button"
          className="link small"
          style={{ display: 'block' }}
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all
            ? 'Show less'
            : fold === 'letters'
              ? `Show all ${text.length.toLocaleString('en-US')} characters`
              : `Show all ${parts.length.toLocaleString('en-US')} ${listed ? 'items' : 'lines'}`}
        </button>
      )}
    </>
  );
}

export function Values({ row, columns }: { row: Row; columns: RowColumn[] }) {
  const [all, setAll] = useState(false);
  const shown = all || columns.length <= values + 10 ? columns : columns.slice(0, values);
  return (
    <>
      <dl className="values">
        {shown.map((column) => {
          const value = cell(row, column.name);
          return (
            <div key={column.name}>
              <dt className="note">{column.label}</dt>
              <dd className={blankWords(value) ? 'blank-cell' : undefined}>
                <Value value={value} />
              </dd>
            </div>
          );
        })}
      </dl>
      {shown.length < columns.length && (
        <p>
          <button type="button" className="link strong" onClick={() => setAll(true)}>
            Show all {columns.length} values
          </button>
        </p>
      )}
    </>
  );
}

type Props = {
  row: Row;
  /** Every column the row should have. */
  columns: RowColumn[];
  /** The columns not opened with the table, and how to get them for this row. */
  missing: string[];
  fill: (names: string[], signal: AbortSignal) => Promise<Row>;
  /** What to say about columns that cannot be shown. */
  note?: string | undefined;
  title: string;
  at: number;
  of: number;
  onMove: (by: number) => void;
  onClose: () => void;
  box: Ref<HTMLElement>;
  children?: (row: Row) => ReactNode;
};

/** One row, every value exactly as the publisher wrote it. */
export function OpenRow({
  row,
  columns,
  missing,
  fill,
  note,
  title,
  at,
  of,
  onMove,
  onClose,
  box,
  children,
}: Props) {
  const [filled, setFilled] = useState<{ row: Row; whole?: Row }>();
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (!missing.length) return;
    const abort = new AbortController();
    setFilled(undefined);
    fill(missing, abort.signal).then(
      (rest) => {
        if (!abort.signal.aborted) setFilled({ row, whole: joined(row, rest) });
      },
      () => {
        if (!abort.signal.aborted) setFilled({ row });
      },
    );
    return () => abort.abort();
    // The missing columns change only together with the row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row, turn]);
  const answer = filled?.row === row ? filled : undefined;
  const whole = missing.length ? answer?.whole : row;
  const absent = new Set(missing);
  return (
    <section ref={box} tabIndex={-1} className="opened-row" aria-labelledby="open-row">
      <div className="head" style={{ marginBottom: 0, flexWrap: 'nowrap', alignItems: 'start' }}>
        <h2 id="open-row">{title.length > 160 ? `${title.slice(0, 160)}…` : title}</h2>
        <div style={{ display: 'flex', gap: 8, flex: 'none' }}>
          <button
            type="button"
            className="step"
            onClick={() => onMove(-1)}
            disabled={at === 0}
            aria-label="Previous row"
          >
            <Arrow to="left" />
          </button>
          <button
            type="button"
            className="step"
            onClick={() => onMove(1)}
            disabled={at === of - 1}
            aria-label="Next row"
          >
            <Arrow to="right" />
          </button>
        </div>
      </div>
      <Values
        row={whole ?? row}
        columns={whole ? columns : columns.filter((column) => !absent.has(column.name))}
      />
      {!whole &&
        (answer ? (
          <p role="alert">
            {count(missing.length, 'more value')} didn’t open.{' '}
            <button type="button" className="link strong" onClick={() => setTurn(turn + 1)}>
              Try again
            </button>
          </p>
        ) : (
          <p role="status">Opening {count(missing.length, 'more value')}</p>
        ))}
      {note && <p className="quiet">{note}</p>}
      {(whole || answer) && children?.(whole ?? row)}
      <button type="button" className="link strong" onClick={onClose}>
        Close this row
      </button>
    </section>
  );
}
