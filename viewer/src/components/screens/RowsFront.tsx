import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { ReadRequest, ReadResult } from '../../domain/types';
import { request } from '../../lib/client';
import { roundsNumbers } from '../../lib/screens/easy';
import { count } from '../../lib/screens/names';
import { isTooLarge, largeWords, readFront, type Label } from '../../lib/screens/read';
import {
  endedEmpty,
  expectsRows,
  lower,
  rowsToShow,
  type Front,
  type Told,
} from '../../lib/screens/rows';
import type { Linked } from '../../lib/screens/named';
import type { WholeFile } from '../../lib/screens/use';
import { FullFile } from './FullFile';
import { CountNotes } from './CountNotes';
import { shownCounts } from '../../lib/screens/counts';
import { RowsChart, lookedAt } from './RowsChart';
import { RowsTable } from './RowsTable';
import { useNames } from './useNames';

type Props = {
  read: ReadRequest;
  known: Label[];
  structured: boolean;
  /** Small enough to open with its newest rows. */
  sortable?: boolean;
  front?: Front | undefined;
  /** The columns that lead to named things in other tables. */
  linked?: Linked;
  tableHref: string;
  rows?: string | undefined;
  /** Where all of the data can be had, for rows too large to open here. */
  file?: WholeFile | undefined;
  /** On the front page: the picture alone. The page names the table above it. */
  from?: {
    /** How to tell these rows, when they were chosen for this page. */ told?: Told;
  };
  tall?: string;
};
const room = 5;
const noColumns: Front['columns'] = [];

export function shownTableRowsLine(front: Front, shownCount: number, totalRows?: string): string {
  const isSample = front.rows.length > shownCount;
  const totalPart = totalRows ? ` of ${totalRows} rows` : ' rows';
  if (front.newest) {
    return isSample
      ? `Showing ${shownCount} newest${totalPart} (from ${front.rows.length} read)`
      : `Showing ${front.rows.length} newest${totalPart}`;
  }
  return isSample
    ? `Showing first ${shownCount}${totalPart} (from ${front.rows.length} read, file order)`
    : lookedAt(front);
}

/** A dataset's first rows, drawn the best way they allow, with some of them written out underneath. */
export function RowsFront({
  read,
  known,
  structured,
  sortable = false,
  front: given,
  linked,
  tableHref,
  rows,
  file,
  from,
  tall,
}: Props) {
  const [front, setFront] = useState(given);
  const [failed, setFailed] = useState<'large' | 'other'>();
  const [turn, setTurn] = useState(0);
  const [at, setAt] = useState<number>();
  useEffect(() => {
    if (front) return;
    const abort = new AbortController();
    setFailed(undefined);
    readFront((body) => request<ReadResult>('/api/read', abort.signal, body), read, {
      known,
      structured,
      sortable,
      ...(linked ? { linked } : {}),
      ...(from?.told ? { every: true } : {}),
    })
      .then((next) => {
        if (!abort.signal.aborted) setFront(next);
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) setFailed(isTooLarge(error) ? 'large' : 'other');
      });
    return () => abort.abort();
  }, [turn]);

  /* An empty answer for a table that has rows by its own catalog is a read that went wrong, not an empty table. */
  const expected = expectsRows(rows);
  const again = () => {
    setFront(undefined);
    setTurn(turn + 1);
  };

  /* The page's main button leads to the rows only while there may be some to see. */
  const none = failed
    ? 'failed'
    : !front || front.rows.length
      ? undefined
      : endedEmpty(front, rows)
        ? 'empty'
        : 'unknown';
  useEffect(() => {
    if (from) return;
    if (none) document.documentElement.dataset.rows = none;
    else delete document.documentElement.dataset.rows;
    dispatchEvent(new Event('rows-known'));
  }, [none, from]);

  const chart = front && 'marks' in front.picture ? front.picture : undefined;
  const place = chart
    ? Math.min(
        at ?? Math.round((chart.marks.length - 1) * (from?.told || front?.newest ? 1 : 0.8)),
        chart.marks.length - 1,
      )
    : 0;
  /* Rows beside the chosen bar, in the chart's own order. */
  const start = chart ? Math.max(0, Math.min(place - 2, chart.marks.length - room)) : 0;
  const beside = useMemo(
    () =>
      !front
        ? []
        : chart
          ? chart.marks.slice(start, start + room).map((mark) => mark.row)
          : rowsToShow(front, room),
    [front, chart, start],
  );
  const nearRows = useMemo(() => beside.map((index) => front!.rows[index]!), [front, beside]);
  const { nameOf, note } = useNames(read, nearRows, front?.columns ?? noColumns, !from);

  /* The front page never opens on an error. It goes without a picture. */
  if (from && (failed || none)) return null;
  if (!front)
    return (
      <div className="waiting">
        {failed === 'large' ? (
          <p role="alert">
            <b>These rows are too large to show on this page.</b> <FullFile file={file} />
          </p>
        ) : failed ? (
          <div role="alert">
            <p>
              <b>The rows didn’t open.</b> The data may still be fine. This site could not read it
              just now.
            </p>
            <p style={{ marginTop: 12 }}>
              <button type="button" className="link strong" onClick={again}>
                Try again
              </button>
            </p>
          </div>
        ) : (
          <p role="status">Opening the rows</p>
        )}
      </div>
    );
  const { picture } = front;
  if (!front.rows.length)
    return (
      <div className={front.end === 'whole' && !expected ? 'blank ended' : 'blank'}>
        <p>
          {expected
            ? `No rows came back, but the catalog lists ${rows} ${rows === '1' ? 'row' : 'rows'}`
            : front.end === 'whole'
              ? 'This table opened and has no rows in it'
              : 'No rows came back, and we couldn’t tell whether there are any'}
        </p>
        {expected && (
          <p style={{ marginTop: 12 }}>
            <button type="button" className="link strong" onClick={again}>
              Try again
            </button>
          </p>
        )}
      </div>
    );

  const current = chart?.marks[place]?.row;
  /* Rows picked for what they hold are not the first ones, so the page says so. */
  const picked = !chart && beside.some((row, index) => row !== index);
  const narrow = [
    front.columns[0]?.name,
    ...(chart
      ? [chart.amount.name, chart.against?.name]
      : [picture.kind === 'kinds' ? picture.column.name : front.columns[1]?.name]),
  ].filter((name): name is string => Boolean(name));
  /* Said only where a number in view lost digits. */
  const rounded = roundsNumbers(
    front.rows,
    beside.map((index) => front.rows[index]!),
    front.columns.map(({ name }) => name),
  );
  const notes = [
    !from && rounded && 'Numbers are rounded here. The Rows page has the exact ones.',
    note,
  ].filter(Boolean);
  const top = picture.kind === 'kinds' ? Math.max(...picture.tallies.map((item) => item.count)) : 1;
  const open = (index: number) => {
    if (chart) setAt(start + index);
    else {
      const order = front.newest ? `&newest=${encodeURIComponent(front.newest.name)}` : '';
      location.assign(`${tableHref}&row=${beside[index]}${order}`);
    }
  };
  return (
    <>
      {chart && (
        <RowsChart
          front={front}
          picture={chart}
          at={place}
          onPick={setAt}
          called={(row, name) => {
            const column = front.columns.find((item) => item.name === name);
            return column && nameOf(row, column)?.text;
          }}
          {...(tall ? { tall } : {})}
          {...(from?.told ? { told: from.told } : {})}
        />
      )}
      {picture.kind === 'kinds' && (
        <>
          <div className="picture-says">
            <p>
              {lookedAt(front)}, counted by <b className="yes">{picture.column.label}</b>.
            </p>
          </div>
          <ul className="names">
            {picture.tallies.map((item) => (
              <li key={item.value}>
                <b>{item.value}</b>
                <i
                  aria-hidden="true"
                  style={{ '--w': `${(item.count / top) * 100}%` } as CSSProperties}
                />
                <span>{count(item.count, 'row')}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {picture.kind === 'rows' && (
        <div className="picture-says">
          <p>
            {shownTableRowsLine(front, nearRows.length, rows)}
            {picked
              ? ', with the most complete ones shown here'
              : front.end === 'whole'
                ? ''
                : front.newest
                  ? ` by ${lower(front.newest.label)}`
                  : ''}
            .
          </p>
        </div>
      )}
      {(!from || picture.kind === 'rows') && (
        <div style={{ marginTop: picture.kind === 'rows' ? 0 : 36 }}>
          <RowsTable
            rows={nearRows}
            columns={front.columns}
            named={nameOf}
            among={front.rows}
            {...(chart ? { open: beside.indexOf(current!) } : {})}
            onOpen={open}
            narrow={narrow}
            caption={
              chart
                ? 'Rows around the one marked on the chart'
                : front.newest
                  ? 'The newest rows'
                  : picked
                    ? 'The most complete of the first rows'
                    : 'The first rows'
            }
          />
          {front.large && (
            <p className="note" style={{ marginTop: 8 }}>
              {largeWords(front.large)}
            </p>
          )}
          {!from && <CountNotes tables={shownCounts(front.columns)} />}
          {notes.length > 0 && (
            <p className="quiet small" style={{ marginTop: 8 }}>
              {notes.join(' ')}
            </p>
          )}
          {!from && (
            <p style={{ marginTop: 12 }}>
              <a className="link strong" href={tableHref}>
                {rows === '1'
                  ? 'Open the only row'
                  : rows
                    ? `Browse all ${rows} rows`
                    : 'Browse the rows'}
              </a>
            </p>
          )}
        </div>
      )}
    </>
  );
}
