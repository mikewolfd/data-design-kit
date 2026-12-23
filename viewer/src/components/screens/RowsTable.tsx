import type { ReactNode } from 'react';
import type { Named } from '../../lib/screens/named';
import {
  blankWords,
  cell,
  holdsNumbers,
  shownText,
  type Row,
  type RowColumn,
} from '../../lib/screens/rows';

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
  /** What an ID stands for, and the page that opens it. */
  named?: (row: Row, column: RowColumn) => Named | undefined;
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
  named,
}: Props) {
  const numbers = new Set(
    columns.filter((column) => holdsNumbers(rows, column.name)).map((column) => column.name),
  );
  /* The first column never leaves the page, so a number too long for that may still wrap. */
  const brief = rows.every((row) => shownText(cell(row, columns[0]?.name ?? '')).length <= 20);
  const kind = (column: RowColumn) =>
    /* The first column opens the row, so it lines up like a name even when it holds numbers. */
    [
      numbers.has(column.name) && (column === columns[0] ? brief && 'digits' : 'num'),
      narrow && !narrow.includes(column.name) && 'wide',
      /* A long title beside a short code would otherwise squeeze it until its end is cut off. */
      column !== columns[0] &&
        rows.every((row) => shownText(cell(row, column.name)).length <= 14) &&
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
            <th key={column.name} scope="col" className={kind(column)}>
              {column.label}
              {head?.(column)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, at) => (
          <tr key={at} aria-current={at === open ? 'true' : undefined}>
            {columns.map((column, index) => {
              const value = cell(row, column.name);
              const thing = named?.(row, column);
              const text = (
                <span className={blankWords(value) ? 'cut blank-cell' : 'cut'}>
                  {shownText(value)}
                </span>
              );
              return (
                <td key={column.name} className={kind(column)}>
                  {thing && (index > 0 || thing.text) ? (
                    <NamedCell
                      named={thing}
                      id={shownText(value)}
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
