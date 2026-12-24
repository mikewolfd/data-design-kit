import { useMemo, type ReactNode } from 'react';
import { easyValues, rawText, type Easy } from '../../lib/screens/easy';
import type { Named } from '../../lib/screens/named';
import type { Order } from '../../lib/screens/sorting';
import { blankWords, cell, holdsNumbers, type Row, type RowColumn } from '../../lib/screens/rows';

type Props = {
  rows: Row[];
  columns: RowColumn[];
  open?: number | undefined;
  onOpen: (at: number) => void;
  caption: string;
  /** Columns a phone has room for. Leave out when the table scrolls sideways. */
  narrow?: string[];
  wide?: boolean;
  head?: (column: RowColumn) => ReactNode;
  /** What a column holds, drawn under its heading. */
  shape?: ((column: RowColumn) => ReactNode) | undefined;
  /** Makes each heading a button that sorts by its column, except for columns that have no order. */
  sort?:
    | {
        by: Order | undefined;
        can: (column: RowColumn) => boolean;
        onSort: (column: RowColumn) => void;
      }
    | undefined;
  /** What an ID stands for, and the page that opens it. */
  named?: (row: Row, column: RowColumn) => Named | undefined;
  /** Values as they are kept. Without it they are rounded and shortened to be read at a glance. */
  raw?: boolean;
  /** All the rows on the page, when these are only some of them, so a column always rounds the same way. */
  among?: Row[];
};

/** The thing itself first, and its ID beneath for anyone who needs it. */
function NamedCell({ named, id, onOpen }: { named: Named; id: ReactNode; onOpen?: () => void }) {
  const link = (inside: ReactNode) => (
    <a className="cut" href={named.href} title={`Opens its record in ${named.title}`}>
      {inside}
    </a>
  );
  if (!named.text) return link(id);
  return (
    <div className="named-cell">
      {link(named.text)}
      {onOpen ? (
        <button type="button" className="link small" title="Open this row" onClick={onOpen}>
          {id}
        </button>
      ) : (
        <span className="quiet small">{id}</span>
      )}
    </div>
  );
}

/** Rows of any shape. The first column opens a row. */
export function RowsTable({
  rows,
  columns,
  open,
  onOpen,
  caption,
  narrow,
  wide,
  head,
  shape,
  sort,
  named,
  raw,
  among = rows,
}: Props) {
  const says = useMemo(
    () =>
      new Map(
        columns.map((column) => [
          column.name,
          raw
            ? (value: unknown): Easy => ({ text: rawText(value) })
            : easyValues(among, column.name),
        ]),
      ),
    [among, columns, raw],
  );
  const say = (row: Row, column: string) => says.get(column)!(cell(row, column));
  const numbers = new Set(
    columns.filter((column) => holdsNumbers(rows, column.name)).map((column) => column.name),
  );
  /* A name needs the room and the place of words, even where its ID is a short number. */
  const names = new Set(
    columns
      .filter((column) => rows.some((row) => named?.(row, column)?.text))
      .map(({ name }) => name),
  );
  /* The first column never leaves the page, so a number too long for that may still wrap. */
  const brief = rows.every((row) => !columns[0] || say(row, columns[0].name).text.length <= 20);
  const kind = (column: RowColumn) =>
    /* The first column opens the row, so it lines up like a name even when it holds numbers. */
    [
      numbers.has(column.name) &&
        !names.has(column.name) &&
        (column === columns[0] ? brief && 'digits' : 'num'),
      narrow && !narrow.includes(column.name) && 'wide',
      /* A long title beside a short code would otherwise squeeze it until its end is cut off. */
      column !== columns[0] &&
        !names.has(column.name) &&
        rows.every((row) => say(row, column.name).text.length <= 14) &&
        'brief',
    ]
      .filter(Boolean)
      .join(' ') || undefined;
  return (
    <table className={wide ? 'table chosen rows' : 'table rows'}>
      <caption className="sr">{caption}</caption>
      <thead>
        <tr>
          {columns.map((column) => (
            <th
              key={column.name}
              scope="col"
              className={kind(column)}
              {...(sort?.by?.column.name === column.name
                ? { 'aria-sort': sort.by.down ? ('descending' as const) : ('ascending' as const) }
                : {})}
            >
              {sort?.can(column) ? (
                <button
                  type="button"
                  className="sorter"
                  title={`Sort by ${column.label}`}
                  onClick={() => sort.onSort(column)}
                >
                  {column.label}
                </button>
              ) : (
                column.label
              )}
              {head?.(column)}
            </th>
          ))}
        </tr>
        {shape && (
          <tr className="shapes">
            {columns.map((column) => (
              <td key={column.name}>{shape(column)}</td>
            ))}
          </tr>
        )}
      </thead>
      <tbody>
        {rows.map((row, at) => (
          <tr key={at} aria-current={at === open ? 'true' : undefined}>
            {columns.map((column, index) => {
              const value = cell(row, column.name);
              const thing = named?.(row, column);
              const { text: said, exact } = say(row, column.name);
              const text = (
                <span className={blankWords(value) ? 'cut blank-cell' : 'cut'} title={exact}>
                  {said}
                </span>
              );
              return (
                <td key={column.name} className={kind(column)}>
                  {thing && (index > 0 || thing.text) ? (
                    <NamedCell
                      named={thing}
                      id={text}
                      {...(index === 0 ? { onOpen: () => onOpen(at) } : {})}
                    />
                  ) : index === 0 ? (
                    <button type="button" className="open" onClick={() => onOpen(at)}>
                      {text}
                    </button>
                  ) : (
                    text
                  )}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
