import type { ReactNode } from 'react';
import {
  blankWords,
  cell,
  drawnNumber,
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
};

const measured = (rows: Row[], column: string) =>
  rows.some((row) => drawnNumber(cell(row, column)) !== undefined) &&
  rows.every((row) => {
    const value = cell(row, column);
    return drawnNumber(value) !== undefined || blankWords(value) !== undefined;
  });

/** Rows of any shape. The first column opens a row. */
export function RowsTable({ rows, columns, open, onOpen, caption, narrow, wide, head }: Props) {
  const numbers = new Set(
    columns.filter((column) => measured(rows, column.name)).map((column) => column.name),
  );
  /* The first column never leaves the page, so a number too long for that may still wrap. */
  const brief = rows.every((row) => shownText(cell(row, columns[0]?.name ?? '')).length <= 20);
  const kind = (column: RowColumn) =>
    /* The first column opens the row, so it lines up like a name even when it holds numbers. */
    [
      numbers.has(column.name) && (column === columns[0] ? brief && 'digits' : 'num'),
      narrow && !narrow.includes(column.name) && 'wide',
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
              const text = (
                <span className={blankWords(value) ? 'cut blank-cell' : 'cut'}>
                  {shownText(value)}
                </span>
              );
              return (
                <td key={column.name} className={kind(column)}>
                  {index === 0 ? (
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
