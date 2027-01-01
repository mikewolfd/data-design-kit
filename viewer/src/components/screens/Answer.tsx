import { useMemo, useState } from 'react';
import { endWords, mostWords } from '../../lib/screens/ask';
import type { Counted } from '../../lib/screens/counts';
import { roundsNumbers, withCommas } from '../../lib/screens/easy';
import { apart, count } from '../../lib/screens/names';
import {
  cell,
  drawnNumber,
  firstColumns,
  nameColumn,
  rankingNameColumn,
  shownText,
  type Row,
  type RowColumn,
} from '../../lib/screens/rows';
import { SideScroll } from '../../../style-guide/src/components/SideScroll';
import { firstPart, saveFile, sheetFile, sheetOf } from '../../lib/screens/sheet';
import { currentPageContext, trackAction } from '../../lib/telemetry';
import { Values } from './OpenRow';
import { CountNotes } from './CountNotes';
import { RowsTable } from './RowsTable';
import { SheetDownload, type SheetSource } from './SheetDownload';

type Props = {
  rows: Row[];
  columns: RowColumn[];
  /** Whether the source has more rows than these. Undefined when it did not say. */
  more: boolean | undefined;
  total?: number | undefined;
  /** The columns' own labels, where the catalog has them. */
  labels: Record<string, string>;
  /** A count for each value is drawn as bars. */
  bars?: string | undefined;
  /** Rows sorted by one column are told by where that column starts. */
  end?: { column: string; way: string } | undefined;
  none: string;
  /** The question, and what was filled in, for the name of a download. */
  file: string;
  filter: string[];
  sheet?: { source: SheetSource; types: Record<string, string> } | undefined;
  /** What the numbers of this answer count. */
  counted?: Counted[];
};
const page = 20;
const room = 8;

/** The answer first, then its rows. A count that stopped early never reads as the whole number. */
export function Answer({
  rows,
  columns: given,
  more,
  total,
  labels,
  bars,
  end,
  none,
  file,
  filter,
  sheet,
  counted = [],
}: Props) {
  const [shown, setShown] = useState(page);
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<number>();
  const columns = useMemo(
    () => apart(given.map((column) => ({ ...column, label: labels[column.name] ?? column.label }))),
    [given, labels],
  );
  const first = useMemo(() => firstColumns(rows, columns, room), [rows, columns]);
  if (!rows.length)
    return (
      <>
        <p className="ask-says" role="status">
          {more === false || total === 0 ? none : 'No rows came back'}
        </p>
        {more !== false && total !== 0 && (
          <p>We couldn’t tell whether every row was looked at, so a match may still be there.</p>
        )}
      </>
    );
  const wide = columns.length > room;
  /* An answer keeps the order its question gave the columns, unless there are too many to show. */
  const showing =
    all || !wide
      ? columns
      : first.flatMap((name) => columns.find((column) => column.name === name) ?? []);
  const top = bars ? Math.max(1, ...rows.map((row) => drawnNumber(cell(row, bars)) ?? 0)) : 1;
  /* A ranking puts the name of each row first, so the sentence above it uses that same name when it is safe to. */
  const lead = showing[0];
  const names = end
    ? rankingNameColumn(rows, columns, end.column, lead)
    : nameColumn(rows, columns);
  const opened = open === undefined ? undefined : rows[open];
  const save = () => {
    const blob = sheetOf(rows, columns, sheet?.types);
    saveFile(
      sheetFile(file, { filter, ...(more === false ? {} : { part: firstPart(rows.length) }) }),
      blob,
    );
    const ctx = currentPageContext();
    trackAction({
      surface: 'export',
      routeTemplate: ctx.routeTemplate,
      itemId: ctx.itemId || file,
      actionName: 'export_csv',
      status: more === false ? 'ok' : 'partial',
      resultCount: rows.length,
      bytes: blob.size,
    });
  };
  const leading = columns[0];
  /* One row has the page to itself, so each value is shown in full. A table would cut long text short. */
  const alone = rows.length === 1 && !bars;
  /* One row shows its values in full, and so do bars. Only the sentence above it can round. */
  const rounded =
    !bars &&
    (alone
      ? Boolean(end) && roundsNumbers(rows, rows, [end!.column])
      : roundsNumbers(
          rows,
          rows.slice(0, shown),
          showing.map(({ name }) => name),
        ));
  return (
    <>
      {/* One row speaks for itself, so only a screen reader is told that it arrived. */}
      <p className={alone && !end && more === false ? 'sr' : 'ask-says'} role="status">
        {bars && leading
          ? mostWords(rows, leading.name, bars, more)
          : end
            ? endWords(rows, end, names)
            : total !== undefined && total > rows.length
              ? count(total, 'row')
              : more
                ? `More than ${count(rows.length, 'row')}`
                : more === undefined
                  ? `At least ${count(rows.length, 'row')}`
                  : count(rows.length, 'row')}
      </p>
      {more !== false && (
        <p className="quiet" style={{ marginBottom: 16 }}>
          {more
            ? `These are the first ${rows.length}. The rest are not shown here.`
            : 'We couldn’t tell whether there are more.'}
        </p>
      )}
      {rounded && (
        <p className="quiet" style={{ marginBottom: 16 }}>
          {alone
            ? 'The number above is rounded. The exact one is below.'
            : 'Numbers are rounded here. Open a row for the exact ones, or download the rows.'}
        </p>
      )}
      <CountNotes tables={counted} />
      {opened && (
        <section className="opened-row" aria-labelledby="answer-row">
          <h2 id="answer-row">
            {names ? shownText(cell(opened, names.name)).slice(0, 160) : `Row ${open! + 1}`}
          </h2>
          <Values row={opened} columns={columns} />
          <button type="button" className="link strong" onClick={() => setOpen(undefined)}>
            Close this row
          </button>
        </section>
      )}
      {alone ? (
        <Values row={rows[0]!} columns={columns} />
      ) : (
        <SideScroll label="Rows of the answer">
          {bars && leading ? (
            <table className="table ask-table">
              <thead>
                <tr>
                  <th scope="col">{leading.label}</th>
                  <th scope="col">Rows</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, shown).map((row, at) => (
                  <tr key={at}>
                    <td>
                      <span className="cut">{shownText(cell(row, leading.name))}</span>
                    </td>
                    <td>
                      <span className="ask-bar">
                        <i
                          aria-hidden="true"
                          style={{ width: `${((drawnNumber(cell(row, bars)) ?? 0) / top) * 80}%` }}
                        />
                        {withCommas(shownText(cell(row, bars)))}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <RowsTable
              wide
              rows={rows.slice(0, shown)}
              among={rows}
              columns={showing}
              {...(open === undefined ? {} : { open })}
              onOpen={(at) => setOpen(at === open ? undefined : at)}
              caption="Rows of the answer"
            />
          )}
        </SideScroll>
      )}
      <div className="actions" style={{ marginTop: 16 }}>
        {rows.length > shown && (
          <button type="button" className="link strong" onClick={() => setShown(shown + page)}>
            Show {Math.min(page, rows.length - shown)} more
          </button>
        )}
        {wide && !alone && (
          <button
            type="button"
            className="link strong"
            aria-expanded={all}
            onClick={() => setAll(!all)}
          >
            {all ? 'Show fewer columns' : `Show all ${columns.length} columns`}
          </button>
        )}
        <button type="button" className="link strong" onClick={save}>
          Download {rows.length === 1 ? 'this row' : `these ${rows.length} rows`} (CSV)
        </button>
      </div>
      {more && sheet && (
        <SheetDownload
          source={sheet.source}
          says="every row of this answer"
          name={file}
          filter={filter}
        />
      )}
    </>
  );
}
