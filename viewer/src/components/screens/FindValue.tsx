import { useState } from 'react';
import type { ExactValue } from '../../domain/types';
import { exampleOf, kindOf, typedPart, typedValue, type Look } from '../../lib/screens/find';
import type { Label } from '../../lib/screens/read';
import type { Row } from '../../lib/screens/rows';

/** One line that asks the whole table for one value. Its box is empty, with a value that is really there as an example. */
export function FindValue({
  columns,
  rows,
  look,
  busy,
  part,
  onLook,
  onFind,
}: {
  columns: Label[];
  /** The first rows of the table, which the examples come from. */
  rows: Row[];
  look: Look;
  busy: boolean;
  /** Whether part of a value can be looked for in a column, and whether that is what it starts with. */
  part: (column: Label) => { can: boolean; first: boolean; why?: string };
  onLook: (look: Look) => void;
  onFind: (look: Look, value: ExactValue) => void;
}) {
  const [wrong, setWrong] = useState('');
  const column = columns.find((item) => item.name === look.column) ?? columns[0]!;
  const known = look.column === column.name ? look.kind : undefined;
  const kind = kindOf(column, rows, known) ?? 'string';
  const { can, first, why } = part(column);
  const inside = can && (look.part ?? first);
  /* A yes or no always shows one of the two, so that is what is asked for before either is chosen. */
  const text = kind === 'boolean' ? (look.text === 'false' ? 'false' : 'true') : look.text;
  const example = exampleOf(column.name, rows);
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
        const typed = inside ? typedPart(text) : typedValue(kind, text);
        if ('wrong' in typed) setWrong(typed.wrong);
        else onFind({ column: column.name, text, kind, part: inside }, typed.value);
      }}
    >
      <label>
        <span>Find rows where</span>
        <select
          className="pick"
          value={column.name}
          /* What was typed stays, so the same words can be tried in another column. */
          onChange={(event) => change({ column: event.target.value, text: look.text })}
        >
          {columns.map((item) => (
            <option key={item.name} value={item.name}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      {can && (
        <label>
          <span>How to match</span>
          <select
            className="pick"
            value={inside ? 'contains' : 'exact'}
            onChange={(event) => change({ ...look, part: event.target.value === 'contains' })}
          >
            <option value="contains">contains</option>
            <option value="exact">is exactly</option>
          </select>
        </label>
      )}
      <label>
        <span>{can ? 'Value' : 'is exactly'}</span>
        {kind === 'boolean' ? (
          <select
            className="pick"
            value={text}
            onChange={(event) => change({ ...look, text: event.target.value })}
          >
            <option value="true">Yes</option>
            <option value="false">No</option>
          </select>
        ) : (
          <input
            className="pick"
            value={text}
            placeholder={example}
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
      {why && <p className="quiet">{why}</p>}
    </form>
  );
}
