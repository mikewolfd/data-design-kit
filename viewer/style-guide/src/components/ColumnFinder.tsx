import { useMemo, useState } from 'react';
import type { Column } from '../data/types';
import { columnWords, count, typeWords } from '../data/words';

import { ColumnCodes, mentions } from './ColumnCodes';
import { useEarly } from './useEarly';

const page = 24;

/** Names that begin the same way are usually about the same thing. Only worth showing on a wide table. */
function groupsOf(columns: Column[]) {
  if (columns.length < 60) return [];
  const start = (name: string) => name.split(/[_\s.]+/)[0] ?? name;
  const totals = new Map<string, string[]>();
  for (const column of columns) totals.set(start(column.name), [...(totals.get(start(column.name)) ?? []), column.name]);
  const big = [...totals].filter(([, names]) => names.length >= 5).sort((a, b) => b[1].length - a[1].length).slice(0, 10);
  const kept = new Set(big.flatMap(([, names]) => names));
  const rest = columns.map((column) => column.name).filter((name) => !kept.has(name));
  return [...big.map(([name, starts]) => ({ name: `Begins with “${name}”`, starts, n: starts.length })), ...(rest.length && big.length ? [{ name: 'Everything else', starts: rest, n: rest.length }] : [])];
}

/** Finds one column among hundreds. Search first, then groups; never five hundred rows at once. */
export function ColumnFinder({ columns, grouped = true }: { columns: Column[]; grouped?: boolean }) {
  const groups = useMemo(() => (grouped ? groupsOf(columns) : []), [columns, grouped]);
  const [text, setText] = useState('');
  const field = useEarly<HTMLInputElement>('', setText);
  const [group, setGroup] = useState<string | null>(null);
  const [shown, setShown] = useState(page);
  const wanted = text.toLowerCase().split(/\s+/).filter(Boolean);
  const inGroup = groups.find((item) => item.name === group);
  const found = columns.filter((column) => {
    const hay = `${column.name} ${columnWords(column.name)} ${column.says ?? ''}`.toLowerCase();
    return (!inGroup || inGroup.starts.includes(column.name)) && wanted.every((word) => hay.includes(word) || column.codes?.some((list) => mentions(list, word)));
  });
  const described = columns.some((column) => column.says);
  const top = Math.max(...groups.map((item) => item.n), 1);
  return (
    <div className="two">
      <div>
        <label className="field"><span className="sr">Find a column</span><input id="find-column" type="search" ref={field} placeholder="Find a column" autoComplete="off" onChange={(event) => { setText(event.target.value); setShown(page); }} style={{ fontSize: 'var(--size-lead)' }} /></label>
        {groups.length > 1 && (
          <div className="choices" role="group" aria-label="Column groups" style={{ marginTop: 24 }}>
            {groups.map((item) => (
              <button key={item.name} type="button" aria-pressed={group === item.name} className={group && group !== item.name ? 'off' : ''} onClick={() => { setGroup(group === item.name ? null : item.name); setShown(page); }}>
                <span>{item.name}</span><span>{item.n}</span><i style={{ '--w': `${(item.n / top) * 100}%` } as React.CSSProperties} />
              </button>
            ))}
          </div>
        )}
      </div>
      <div>
        <p role="status" style={{ fontSize: 'var(--size-lead)' }}><b>{found.length === columns.length ? `All ${count(columns.length, 'column')}` : `${found.length} of ${columns.length} columns`}</b></p>
        {!described && <p className="quiet">The publisher has not described any of them, so names are all there is.</p>}
        {found.length === 0 ? (
          <div className="outcome" style={{ marginTop: 12 }}><h2>No column mentions “{text}”</h2><p>We looked through every column name{columns.some((column) => column.codes) ? ', description and listed value' : ' and description'}{group ? ` in ${group}` : ''}.</p><div className="actions"><button type="button" className="main" onClick={() => { setText(''); setGroup(null); if (field.current) field.current.value = ''; }}>Show all columns</button></div></div>
        ) : (
          <ul className="rules begin" style={{ marginTop: 12 }}>
            {found.slice(0, shown).map((column) => (
              <li key={column.name}>
                <b>{columnWords(column.name)}</b> <span className="quiet small">{typeWords(column.type)}</span>
                {described && <p className="small">{column.says ?? <span className="quiet">Not described.</span>}</p>}
                <p className="small quiet"><code>{column.name}</code></p>
                {column.codes?.map((list, at) => <ColumnCodes key={at} list={list} wanted={wanted.filter((word) => !`${column.name} ${columnWords(column.name)} ${column.says ?? ''}`.toLowerCase().includes(word))} />)}
              </li>
            ))}
          </ul>
        )}
        {found.length > shown && <button type="button" className="link strong" onClick={() => setShown(shown + page)}>Show {Math.min(page, found.length - shown)} more</button>}
      </div>
    </div>
  );
}
