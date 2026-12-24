import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useEarly } from '../../../style-guide/src/components/useEarly';
import { traceColumn } from '../../lib/screens/plainly';
import { beside, type Label } from '../../lib/screens/read';

const page = 12;

/** A column that is added lands beside the row's name, where it can be seen to arrive. */
export const toggled = (now: string[], name: string) =>
  now.includes(name) ? now.filter((item) => item !== name) : beside(now, name);

/** Removes a column from its own heading, while columns are being chosen. */
export function Remove({ column, onRemove }: { column: Label; onRemove: (name: string) => void }) {
  return (
    <button
      type="button"
      className="link"
      onClick={(event) => {
        /* This button leaves with its column, so the keyboard moves to the next one, or to the search after the last. */
        const heading = event.currentTarget.closest('th');
        const next = heading?.nextElementSibling ?? heading?.previousElementSibling;
        (next?.querySelector('button') ?? document.getElementById('choose-column'))?.focus();
        onRemove(column.name);
      }}
      aria-label={`Remove ${column.label}`}
    >
      Remove
    </button>
  );
}

/** The line right above a table: what is showing, how many columns, and the choice of others, which opens below it. */
export function ColumnPicker({
  columns,
  chosen,
  start,
  open,
  onOpen,
  onChoose,
  also,
  children,
}: {
  columns: Label[];
  chosen: string[];
  /** The columns the table opened with. */
  start: string[];
  open: boolean;
  onOpen: (open: boolean) => void;
  onChoose: (names: string[]) => void;
  /** Another tool for the whole table, beside the choice of columns. */
  also?: ReactNode;
  /** What the line says about the rows. */
  children: ReactNode;
}) {
  const [text, setText] = useState('');
  const field = useEarly<HTMLInputElement>('', setText);
  const [shown, setShown] = useState(page);
  const opener = useRef<HTMLButtonElement>(null);
  const done = useRef<HTMLButtonElement>(null);
  const wanted = text.toLowerCase().split(/\s+/).filter(Boolean);
  /* What only a computer needs can still be chosen, after everything a person might want. */
  const inOrder = [
    ...columns.filter(({ name }) => !traceColumn(name)),
    ...columns.filter(({ name }) => traceColumn(name)),
  ];
  const found = inOrder.filter((column) =>
    wanted.every((word) => `${column.name} ${column.label}`.toLowerCase().includes(word)),
  );
  useEffect(() => {
    if (open) field.current?.focus();
  }, [open, field]);
  const close = () => {
    onOpen(false);
    setText('');
    setShown(page);
    opener.current?.focus();
  };
  const same = chosen.length === start.length && chosen.every((name, at) => name === start[at]);
  return (
    <>
      <div className="status columns-line">
        <div>{children}</div>
        {(columns.length > 1 || also) && (
          <p className="tools">
            {also}
            {columns.length > 1 && (
              <>
                <span role="status" className="wide">
                  <b>{chosen.length}</b> of {columns.length} columns
                </span>{' '}
                <button
                  ref={opener}
                  type="button"
                  className="link strong"
                  aria-expanded={open}
                  onClick={() => (open ? close() : onOpen(true))}
                >
                  Choose columns
                </button>
              </>
            )}
          </p>
        )}
      </div>
      {open && (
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
                      onChange={() => onChoose(toggled(chosen, column.name))}
                    />
                    <span>{column.label}</span>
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
            <button ref={done} type="button" className="link strong" onClick={close}>
              Done
            </button>
            {found.length > shown && (
              <button
                type="button"
                className="link"
                onClick={() => {
                  /* The last press takes this button away. */
                  if (found.length <= shown + page * 3) done.current?.focus();
                  setShown(shown + page * 3);
                }}
              >
                {found.length - shown > page * 3
                  ? `Show ${page * 3} more of ${found.length}`
                  : `Show the other ${found.length - shown}`}
              </button>
            )}
            {!same && (
              <button
                type="button"
                className="link"
                onClick={() => {
                  done.current?.focus();
                  onChoose(start);
                }}
              >
                Back to the first {start.length}
              </button>
            )}
          </p>
        </section>
      )}
    </>
  );
}
