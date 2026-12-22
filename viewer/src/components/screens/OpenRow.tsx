import type { Ref } from 'react';
import { exactStringify, isExactNumber } from '../../domain/exact';
import { blankWords, cell, valueText, type Row, type RowColumn } from '../../lib/screens/rows';
import { Arrow } from '../../../style-guide/src/components/Marks';

type Props = {
  row: Row;
  columns: RowColumn[];
  title: string;
  at: number;
  of: number;
  onMove: (by: number) => void;
  onClose: () => void;
  box: Ref<HTMLElement>;
  children?: React.ReactNode;
};

export function Values({ row, columns }: { row: Row; columns: RowColumn[] }) {
  return (
    <dl className="values">
      {columns.map((column) => {
        const value = cell(row, column.name);
        const nested =
          value !== null &&
          typeof value === 'object' &&
          !isExactNumber(value) &&
          !blankWords(value);
        return (
          <div key={column.name}>
            <dt className="note">{column.label}</dt>
            <dd className={blankWords(value) ? 'blank-cell' : undefined}>
              {nested ? (
                <pre>{exactStringify(value)}</pre>
              ) : typeof value === 'string' && /^https?:\/\/\S+$/.test(value) ? (
                <a href={value} rel="noreferrer">
                  {value}
                </a>
              ) : (
                valueText(value)
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/** One row, every value exactly as the publisher wrote it. */
export function OpenRow({ row, columns, title, at, of, onMove, onClose, box, children }: Props) {
  return (
    <section ref={box} tabIndex={-1} className="opened-row" aria-labelledby="open-row">
      <div className="head" style={{ marginBottom: 0, flexWrap: 'nowrap', alignItems: 'start' }}>
        <h2 id="open-row">{title}</h2>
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
      <Values row={row} columns={columns} />
      {children}
      <button type="button" className="link strong" onClick={onClose}>
        Close this row
      </button>
    </section>
  );
}
