import { useState } from 'react';
import { typeWords } from '../../lib/screens/names';
import type { Label } from '../../lib/screens/read';
import { ColumnPicker } from './ColumnPicker';

/** A table whose rows this site cannot open. The columns are real and the cells stay blank. */
export function EmptyTable({
  columns,
  start,
  why,
}: {
  columns: Label[];
  start: string[];
  why: string;
}) {
  const [chosen, setChosen] = useState(start);
  const toggle = (name: string) =>
    setChosen((now) => (now.includes(name) ? now.filter((item) => item !== name) : [...now, name]));
  const table = chosen.flatMap((name) => columns.find((column) => column.name === name) ?? []);
  return (
    <>
      <div className="head" style={{ marginBottom: 12 }}>
        <h2>Your table</h2>
        <p role="status" className="quiet">
          {chosen.length} of {columns.length} columns showing
        </p>
      </div>
      {table.length > 0 ? (
        <div
          className="scroll"
          tabIndex={0}
          role="region"
          aria-label="Your table, scrolls sideways"
        >
          <table className="table chosen">
            <thead>
              <tr>
                {table.map((column) => (
                  <th key={column.name} scope="col">
                    {column.label}
                    <small>{typeWords(column.type)}</small>
                    <button
                      type="button"
                      className="link"
                      onClick={() => toggle(column.name)}
                      aria-label={`Remove ${column.label}`}
                    >
                      Remove
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {[0, 1, 2].map((row) => (
                <tr key={row} aria-hidden="true">
                  {table.map((column) => (
                    <td key={column.name}>
                      <i className="gap" />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>No columns chosen. Add one below.</p>
      )}
      <p className="quiet" style={{ marginTop: 12 }}>
        {why} The cells are blank and the columns are real.
      </p>
      <div className="section">
        <ColumnPicker columns={columns} chosen={chosen} onToggle={toggle} />
      </div>
    </>
  );
}
