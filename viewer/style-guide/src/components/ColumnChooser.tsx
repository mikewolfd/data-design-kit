import { useEffect, useRef, useState } from 'react';
import { lineUp } from '../data/opening';
import type { Column } from '../data/types';
import { columnWords, count, typeWords } from '../data/words';
import { SideScroll } from './SideScroll';
import { useEarly } from './useEarly';

const page = 12;
const rowsShown = 25;
/** Short capitals such as "TQ" are the publisher's own label, not a word. */
const called = (name: string) => (/^[A-Z]{2,4}$/.test(name) ? name : columnWords(name));

/** A wide table opens with some of its columns. The link beside the count, above the table, chooses others. */
export function ColumnChooser({
  columns,
  start,
  rows,
}: {
  columns: Column[];
  start: string[];
  /** Rows in the publisher's column order. Without them the cells are drawn blank. */
  rows?: string[][];
}) {
  const [chosen, setChosen] = useState(start);
  const [choosing, setChoosing] = useState(false);
  const [text, setText] = useState('');
  const field = useEarly<HTMLInputElement>('', setText);
  const [shown, setShown] = useState(page);
  const [deep, setDeep] = useState(rowsShown);
  const opener = useRef<HTMLButtonElement>(null);
  const table = useRef<HTMLDivElement>(null);
  const wanted = text.toLowerCase().split(/\s+/).filter(Boolean);
  const found = columns.filter((column) =>
    wanted.every((word) => `${column.name} ${called(column.name)}`.toLowerCase().includes(word)),
  );
  /* A column that is added lands beside the row's name, where it can be seen to arrive. */
  const toggle = (name: string) =>
    setChosen((now) =>
      now.includes(name)
        ? now.filter((item) => item !== name)
        : [...now.slice(0, 1), name, ...now.slice(1)],
    );
  const open = chosen.flatMap((name) => {
    const at = columns.findIndex((column) => column.name === name);
    const column = columns[at];
    if (!column) return [];
    return [{ ...column, at, right: lineUp((rows ?? []).map((row) => row[at] ?? '')) }];
  });
  useEffect(() => {
    if (choosing) field.current?.focus();
  }, [choosing, field]);
  /* The line above the table counts the columns in view, so it has to look again when they change. */
  useEffect(() => {
    table.current?.querySelector('.side-box')?.dispatchEvent(new Event('scroll'));
  }, [chosen]);
  const same = chosen.length === start.length && chosen.every((name, at) => name === start[at]);
  const close = () => {
    setChoosing(false);
    setText('');
    setShown(page);
    opener.current?.focus();
  };
  return (
    <>
      <div className="status columns-line">
        <p>
          {rows ? (
            <>
              Showing{' '}
              <b>
                {rows.length > deep
                  ? `${deep} of ${count(rows.length, 'row')}`
                  : `all ${count(rows.length, 'row')}`}
              </b>
            </>
          ) : (
            'No rows are connected here'
          )}
        </p>
        <p>
          <span role="status">
            <b>{chosen.length}</b> of {columns.length} columns
          </span>{' '}
          <button
            ref={opener}
            type="button"
            className="link strong"
            aria-expanded={choosing}
            onClick={() => (choosing ? close() : setChoosing(true))}
          >
            Choose columns
          </button>
        </p>
      </div>
      {choosing && (
        <section className="columns-panel" aria-label="Choose columns">
          <label className="field">
            <span className="sr">Find a column</span>
            <input
              id="choose-column"
              type="search"
              ref={field}
              placeholder="Find a column by name"
              autoComplete="off"
              onChange={(event) => {
                setText(event.target.value);
                setShown(page);
              }}
              style={{ fontSize: 'var(--size-lead)' }}
            />
          </label>
          {found.length > 0 ? (
            <ul className="picker">
              {found.slice(0, shown).map((column) => (
                <li key={column.name}>
                  <label className="tick">
                    <input
                      type="checkbox"
                      checked={chosen.includes(column.name)}
                      onChange={() => toggle(column.name)}
                    />
                    <span>{called(column.name)}</span>
                  </label>
                </li>
              ))}
            </ul>
          ) : (
            <p style={{ marginTop: 16 }}>
              No column name contains “{text}”. We looked through all {columns.length}.
            </p>
          )}
          <p className="actions">
            <button type="button" className="link strong" onClick={close}>
              Done
            </button>
            {found.length > shown && (
              <button type="button" className="link" onClick={() => setShown(shown + page * 3)}>
                Show {Math.min(page * 3, found.length - shown)} more
              </button>
            )}
            {!same && (
              <button type="button" className="link" onClick={() => setChosen(start)}>
                Back to the first {start.length}
              </button>
            )}
          </p>
        </section>
      )}
      <div ref={table}>
        {open.length > 0 ? (
          <SideScroll label="Your table, scrolls sideways">
            <table className="table side-table chosen">
              <thead>
                <tr>
                  {open.map((column) => (
                    <th key={column.name} scope="col" className={column.right ? 'num' : undefined}>
                      {called(column.name)}
                      {!rows && <small>{typeWords(column.type)}</small>}
                      {choosing && (
                        <button
                          type="button"
                          className="link"
                          onClick={() => toggle(column.name)}
                          aria-label={`Remove ${called(column.name)}`}
                        >
                          Remove
                        </button>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(rows ?? [[], [], []]).slice(0, deep).map((row, line) => (
                  <tr key={line} aria-hidden={rows ? undefined : true}>
                    {open.map((column, place) => {
                      const cell = rows ? row[column.at] : <i className="gap" />;
                      const right = column.right ? 'num' : undefined;
                      return place === 0 && rows ? (
                        <th key={column.name} scope="row">
                          {cell}
                        </th>
                      ) : (
                        <td key={column.name} className={right}>
                          {cell}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </SideScroll>
        ) : (
          <p>No columns chosen. Choose one above.</p>
        )}
      </div>
      {rows && rows.length > deep && (
        <button
          type="button"
          className="link strong"
          style={{ marginTop: 12 }}
          onClick={() => setDeep(deep + rowsShown)}
        >
          Show {Math.min(rowsShown, rows.length - deep)} more rows
        </button>
      )}
      {!rows && (
        <p className="quiet" style={{ marginTop: 12 }}>
          The cells are blank. The columns are real.
        </p>
      )}
    </>
  );
}
