import { useState } from 'react';
import type { ExactValue } from '../../domain/types';
import { kindOf, sampleOf, typedValue, type Look } from '../../lib/screens/find';
import type { Label } from '../../lib/screens/read';
import type { Row } from '../../lib/screens/rows';

/** One line that asks the whole table for one value. It opens on a value that is really there. */
export function FindValue({
  columns,
  rows,
  look,
  busy,
  onLook,
  onFind,
}: {
  columns: Label[];
  /** The first rows of the table, which the examples come from. */
  rows: Row[];
  look: Look;
  busy: boolean;
  onLook: (look: Look) => void;
  onFind: (look: Look, value: ExactValue) => void;
}) {
  const [wrong, setWrong] = useState('');
  const column = columns.find((item) => item.name === look.column) ?? columns[0]!;
  const known = look.column === column.name ? look.kind : undefined;
  const kind = kindOf(column, rows, known) ?? 'string';
  const change = (next: Look) => {
    setWrong('');
    onLook(next);
  };
  return (
    <form
      className="find-value"
      aria-label="Look up one value"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        const typed = typedValue(kind, look.text);
        if ('wrong' in typed) setWrong(typed.wrong);
        else onFind({ ...look, kind }, typed.value);
      }}
    >
      <label>
        <span>Find rows where</span>
        <select
          className="pick"
          value={column.name}
          onChange={(event) =>
            change({ column: event.target.value, text: sampleOf(event.target.value, rows) })
          }
        >
          {columns.map((item) => (
            <option key={item.name} value={item.name}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>is exactly</span>
        {kind === 'boolean' ? (
          <select
            className="pick"
            value={look.text === 'false' ? 'false' : 'true'}
            onChange={(event) => change({ ...look, text: event.target.value })}
          >
            <option value="true">Yes</option>
            <option value="false">No</option>
          </select>
        ) : (
          <input
            className="pick"
            value={look.text}
            inputMode={kind === 'integer' || kind === 'number' ? 'decimal' : undefined}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={2000}
            aria-invalid={wrong ? true : undefined}
            aria-describedby={wrong ? 'find-value-wrong' : undefined}
            onChange={(event) => change({ ...look, text: event.target.value })}
          />
        )}
      </label>
      <button type="submit" className="link strong" aria-disabled={busy}>
        Find these rows
      </button>
      <p id="find-value-wrong" role="alert">
        {wrong}
      </p>
    </form>
  );
}
