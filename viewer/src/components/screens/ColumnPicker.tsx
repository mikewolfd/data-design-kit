import { useState } from 'react';
import { useEarly } from '../../../style-guide/src/components/useEarly';
import type { Label } from '../../lib/screens/read';

const page = 30;

/** Finds columns by name and adds or removes them from the table above. */
export function ColumnPicker({
  columns,
  chosen,
  onToggle,
}: {
  columns: Label[];
  chosen: string[];
  onToggle: (name: string) => void;
}) {
  const [text, setText] = useState('');
  const field = useEarly<HTMLInputElement>('', setText);
  const [shown, setShown] = useState(page);
  const wanted = text.toLowerCase().split(/\s+/).filter(Boolean);
  const found = columns.filter((column) =>
    wanted.every((word) => `${column.name} ${column.label}`.toLowerCase().includes(word)),
  );
  return (
    <>
      <div className="head">
        <h2>Choose columns</h2>
        <p className="quiet" role="status">
          {found.length === columns.length
            ? `All ${columns.length}`
            : `${found.length} of ${columns.length} match`}
        </p>
      </div>
      <label className="field">
        <span className="sr">Find a column</span>
        <input
          id="choose-column"
          type="search"
          ref={field}
          placeholder="Find a column"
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
                  onChange={() => onToggle(column.name)}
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
      {found.length > shown && (
        <button type="button" className="link strong" onClick={() => setShown(shown + page)}>
          Show {Math.min(page, found.length - shown)} more
        </button>
      )}
    </>
  );
}
