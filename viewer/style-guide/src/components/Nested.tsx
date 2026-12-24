import { useState } from 'react';
import { columnWords, count } from '../data/words';

type Group = Record<string, unknown>;
const isGroup = (value: unknown): value is Group =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Uint8Array);
const isPlain = (value: unknown) => value === null || typeof value !== 'object';
const few = 5;
const deepest = 3;

function Plain({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="quiet">Blank</span>;
  if (value === '') return <span className="quiet">Empty text</span>;
  if (typeof value === 'boolean') return <>{value ? 'Yes' : 'No'}</>;
  return <>{String(value)}</>;
}

/** The names a list of groups shares, or none when the groups hold more than plain values. */
function shared(list: unknown[]): string[] {
  if (!list.length || !list.every(isGroup)) return [];
  const names = [...new Set(list.flatMap((item) => Object.keys(item)))];
  return names.length <= 4 &&
    list.every((item) => names.every((name) => isPlain(item[name] ?? null)))
    ? names
    : [];
}

function List({ list, depth }: { list: unknown[]; depth: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? list : list.slice(0, few);
  const names = shared(list);
  return (
    <>
      {names.length > 0 ? (
        <div className="scroll" tabIndex={0} role="region" aria-label="A small table">
          <table className="nested-table">
            <thead>
              <tr>
                {names.map((name) => (
                  <th key={name} scope="col">
                    {columnWords(name)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((item, at) => (
                <tr key={at}>
                  {names.map((name) => (
                    <td key={name}>
                      <Plain value={(item as Group)[name]} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <ol className="nested-list">
          {shown.map((item, at) => (
            <li key={at}>
              <Nested value={item} depth={depth + 1} />
            </li>
          ))}
        </ol>
      )}
      {list.length > few && (
        <button type="button" className="link" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${list.length.toLocaleString('en-US')}`}
        </button>
      )}
    </>
  );
}

/** A value that holds other values, read as words and small tables instead of code. */
export function Nested({ value, depth = 0 }: { value: unknown; depth?: number }) {
  if (value instanceof Uint8Array)
    return (
      <span className="quiet">{count(value.length, 'byte')}, not text. The download has them</span>
    );
  if (isPlain(value)) return <Plain value={value} />;
  const parts = Array.isArray(value) ? value : Object.entries(value as Group);
  if (!parts.length)
    return <span className="quiet">{Array.isArray(value) ? 'Empty list' : 'Empty group'}</span>;
  const inside = Array.isArray(value) ? (
    <List list={value} depth={depth} />
  ) : (
    <dl className="nested-group">
      {(parts as [string, unknown][]).map(([name, item]) => (
        <div key={name}>
          <dt>{columnWords(name)}</dt>
          <dd>
            <Nested value={item} depth={depth + 1} />
          </dd>
        </div>
      ))}
    </dl>
  );
  if (depth < deepest) return inside;
  return (
    <details className="more">
      <summary>Open the next level</summary>
      {inside}
    </details>
  );
}
