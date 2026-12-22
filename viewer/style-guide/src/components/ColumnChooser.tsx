import { useState } from 'react';
import type { Column } from '../data/types';
import { columnWords, typeWords } from '../data/words';

import { useEarly } from './useEarly';

const page = 30;

/** A table with hundreds of columns starts with a few. Readers add the ones they need and keep the row label in view. */
export function ColumnChooser({ columns, start }: { columns: Column[]; start: string[] }) {
  const [chosen, setChosen] = useState(start);
  const [text, setText] = useState('');
  const field = useEarly<HTMLInputElement>('', setText);
  const [shown, setShown] = useState(page);
  const wanted = text.toLowerCase().split(/\s+/).filter(Boolean);
  const found = columns.filter((column) => wanted.every((word) => `${column.name} ${columnWords(column.name)}`.toLowerCase().includes(word)));
  const toggle = (name: string) => setChosen((now) => (now.includes(name) ? now.filter((item) => item !== name) : [...now, name]));
  const table = chosen.map((name) => columns.find((column) => column.name === name)).filter((column): column is Column => Boolean(column));
  return (
    <>
      <div className="head" style={{ marginBottom: 12 }}><h2>Your table</h2><p role="status" className="quiet">{chosen.length} of {columns.length} columns showing</p></div>
      {table.length > 0 ? (
        <div className="scroll" tabIndex={0} role="region" aria-label="Your table, scrolls sideways">
          <table className="table chosen">
            <thead><tr>{table.map((column) => <th key={column.name} scope="col">{columnWords(column.name)}<small>{typeWords(column.type)}</small><button type="button" className="link" onClick={() => toggle(column.name)} aria-label={`Remove ${columnWords(column.name)}`}>Remove</button></th>)}</tr></thead>
            <tbody>{[0, 1, 2].map((row) => <tr key={row} aria-hidden="true">{table.map((column) => <td key={column.name}><i className="gap" /></td>)}</tr>)}</tbody>
          </table>
        </div>
      ) : <p>No columns chosen. Add one below.</p>}
      <p className="quiet" style={{ marginTop: 12 }}>No rows are connected here, so the cells are blank. The columns are real.</p>
      <div className="section">
        <div className="head"><h2>Add columns</h2><p className="quiet" role="status">{found.length === columns.length ? `All ${columns.length}` : `${found.length} of ${columns.length} match`}</p></div>
        <label className="field"><span className="sr">Find a column</span><input id="choose-column" type="search" ref={field} placeholder="Find a column, such as “deceased”" autoComplete="off" onChange={(event) => { setText(event.target.value); setShown(page); }} style={{ fontSize: 'var(--size-lead)' }} /></label>
        {found.length > 0 ? (
          <ul className="picker">
            {found.slice(0, shown).map((column) => <li key={column.name}><label className="tick"><input type="checkbox" checked={chosen.includes(column.name)} onChange={() => toggle(column.name)} /><span>{columnWords(column.name)}</span></label></li>)}
          </ul>
        ) : <p style={{ marginTop: 16 }}>No column name contains “{text}”. We looked through all {columns.length}.</p>}
        {found.length > shown && <button type="button" className="link strong" onClick={() => setShown(shown + page)}>Show {Math.min(page, found.length - shown)} more</button>}
      </div>
    </>
  );
}
