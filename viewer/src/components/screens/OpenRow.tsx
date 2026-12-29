import { useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import {
  blankWords,
  bytesIn,
  cell,
  groupIn,
  groupLines,
  shownText,
  valueText,
  type Row,
  type RowColumn,
} from '../../lib/screens/rows';
import { decodeExactBinary } from '../../domain/exact';
import { findMark, markedText } from '../../lib/screens/mark';
import { hasAmounts, numberText, withCommas } from '../../lib/screens/easy';
import { isHash } from '../../lib/screens/hashes';
import { traceColumn } from '../../lib/screens/plainly';
import { count } from '../../lib/screens/names';
import { CountNote } from './CountNotes';
import { Nested } from './Nested';
import { Arrow } from '../../../style-guide/src/components/Marks';

/** How much of one value, and how many values, are shown before someone asks for the rest. */
const lines = 20;
const letters = 2000;
const values = 60;

/** Bytes are not text, so they are counted here and kept whole in a file. */
function Bytes({ value, size, name }: { value: unknown; size: number; name: string }) {
  const save = () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(
      new Blob([decodeExactBinary(value)!.slice()], { type: 'application/octet-stream' }),
    );
    link.download = `${name.replace(/[^\w.-]+/g, '-').slice(0, 60)}.bin`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  return (
    <>
      <span className="quiet">{count(size, 'byte')}, not text</span>
      {size > 0 && (
        <button type="button" className="link small" style={{ display: 'block' }} onClick={save}>
          Download {size === 1 ? 'it' : 'them'}
        </button>
      )}
    </>
  );
}

/** Text with the words a link pointed at set apart, and brought into view once. */
function AtMark({ text, at, whole }: { text: string; at: [number, number]; whole: boolean }) {
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    /* The opened row takes the focus at the same moment, which would scroll back to its top. */
    const next = requestAnimationFrame(() => box.current?.scrollIntoView({ block: 'center' }));
    return () => cancelAnimationFrame(next);
  }, []);
  const { before, words, after } = markedText(text, at, whole);
  return (
    <>
      {before}
      <mark ref={box}>{words}</mark>
      {after}
    </>
  );
}

/** Text in full, with a very long one folded so the values after it can still be reached. */
function Long({ parts, code, mark }: { parts: string[]; code?: boolean; mark?: string }) {
  const [all, setAll] = useState(false);
  const text = parts.join('\n');
  const at = mark ? findMark(text, mark) : undefined;
  const fold = parts.length > lines + 5 ? 'lines' : text.length > letters * 1.5 ? 'letters' : '';
  const shown =
    all || !fold
      ? text
      : fold === 'lines'
        ? parts.slice(0, lines).join('\n').slice(0, letters)
        : `${text.slice(0, letters)}…`;
  return (
    <>
      {at ? <AtMark text={text} at={at} whole={all || !fold} /> : code ? <pre>{shown}</pre> : shown}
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
              : `Show all ${parts.length.toLocaleString('en-US')} lines`}
        </button>
      )}
    </>
  );
}

/** One value in full: lists and groups as words and small tables, with the exact JSON one press away. */
function Value({ value, name, mark }: { value: unknown; name: string; mark?: string }) {
  const [json, setJson] = useState(false);
  const group = useMemo(() => groupIn(value), [value]);
  if (typeof value === 'string' && value.length <= letters && /^https?:\/\/\S+$/.test(value))
    return (
      <a href={value} rel="noreferrer">
        {value}
      </a>
    );
  const bytes = bytesIn(value);
  if (bytes !== undefined) return <Bytes value={value} size={bytes} name={name} />;
  if (group && !blankWords(group))
    return (
      <>
        {json ? <Long code parts={groupLines(group)} /> : <Nested value={group} />}
        <button
          type="button"
          className="link small"
          style={{ display: 'block' }}
          onClick={() => setJson(!json)}
        >
          {json ? 'Show as words' : 'Show as JSON'}
        </button>
      </>
    );
  const exact = valueText(value);
  /* A date reads the way the table writes it, with the publisher's own text beneath. */
  const said = exact.length < 40 ? shownText(value) : exact;
  const number = numberText(value);
  const easy = number !== undefined && hasAmounts(name, [number]) ? withCommas(said) : said;
  /* Commas leave nothing out, so they need no second line. */
  if (said === exact && easy !== said) return <>{easy}</>;
  if (said !== exact)
    return (
      <>
        {easy}
        <br />
        <span className="quiet small">{exact}</span>
      </>
    );
  return <Long parts={exact.split('\n')} {...(mark ? { mark } : {})} />;
}

export function Values({
  row,
  columns: given,
  mark,
}: {
  row: Row;
  columns: RowColumn[];
  /** Words a link pointed at. The first value with them opens there. */
  mark?: string | undefined;
}) {
  const [all, setAll] = useState(false);
  const [coded, setCoded] = useState(false);
  /* Long made codes wait below the values a person reads, unless the row holds nothing else. */
  const codes = given.filter(
    ({ name }) =>
      isHash(cell(row, name)) || (traceColumn(name) && typeof cell(row, name) === 'string'),
  );
  const folded = codes.length > 0 && codes.length < given.length ? codes : [];
  const filled = given.filter((column) => !folded.includes(column));
  /* A few blanks can matter side by side. More than that push the values apart, so one line names them. */
  const blanks = filled.filter(({ name }) => cell(row, name) === null);
  const named = blanks.length > 2 && blanks.length < filled.length ? blanks : [];
  const read = filled.filter((column) => !named.includes(column));
  const columns = coded ? [...read, ...folded] : read;
  const marked = mark
    ? columns.find((column) => {
        const value = cell(row, column.name);
        return typeof value === 'string' && findMark(value, mark);
      })
    : undefined;
  const shown =
    all || columns.length <= values + 10
      ? columns
      : columns.filter((column, at) => at < values || column === marked);
  return (
    <>
      <dl className="values">
        {shown.map((column) => {
          const value = cell(row, column.name);
          return (
            <div key={column.name}>
              <dt className="note">{column.label}</dt>
              <dd className={blankWords(value) ? 'blank-cell' : undefined}>
                <Value
                  value={value}
                  name={column.name}
                  {...(mark && column === marked ? { mark } : {})}
                />
                {column.counts !== undefined && !blankWords(value) && (
                  <div className="quiet small">
                    <CountNote name={column.name} says={column.counts} />
                  </div>
                )}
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
      {named.length > 0 && (
        <p className="quiet small">
          No value in {count(named.length, 'column')}: {named.map(({ label }) => label).join(', ')}
        </p>
      )}
      {folded.length > 0 && (
        <p>
          <button
            type="button"
            className="link small"
            aria-expanded={coded}
            onClick={() => {
              setCoded(!coded);
              if (!coded) setAll(true);
            }}
          >
            {coded ? 'Hide' : 'Show'} {count(folded.length, 'value')} made for computers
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
  /** The columns not opened with the table, and how to get the whole row. */
  missing: string[];
  fill: (row: Row, missing: string[], signal: AbortSignal) => Promise<Row>;
  /** What to say about columns that cannot be shown. */
  note?: string | undefined;
  title: string;
  /** Words a link pointed at in this row. */
  mark?: string | undefined;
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
  mark,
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
    fill(row, missing, abort.signal).then(
      (whole) => {
        if (!abort.signal.aborted) setFilled({ row, whole });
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
            className="link"
            style={{ marginRight: 8 }}
            aria-label="Close, back to the table"
            onClick={onClose}
          >
            Close
          </button>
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
      {mark &&
        whole &&
        !columns.some(({ name }) => findMark(valueText(cell(whole, name)), mark)) && (
          <p role="status">
            Your link points to the words “{mark}”, but they aren’t in this row now.
          </p>
        )}
      <Values
        mark={mark}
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
