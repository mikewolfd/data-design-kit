import { useMemo, useState } from 'react';
import { useEarly } from '../../../style-guide/src/components/useEarly';
import { ColumnCodes } from '../../../style-guide/src/components/ColumnCodes';
import { count, typeWords, type Column } from '../../lib/screens/names';

const first = 8;
const page = 24;

/** Names that begin the same way are usually about the same thing. Only worth showing on a wide table. */
function groupsOf(columns: Column[]) {
  if (columns.length < 60) return [];
  const start = (name: string) => name.split(/[_\s.]+/)[0] ?? name;
  const totals = new Map<string, string[]>();
  for (const column of columns)
    totals.set(start(column.name), [...(totals.get(start(column.name)) ?? []), column.name]);
  const big = [...totals]
    .filter(([, names]) => names.length >= 5)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 10);
  const kept = new Set(big.flatMap(([, names]) => names));
  const rest = columns.map((column) => column.name).filter((name) => !kept.has(name));
  return [
    ...big.map(([name, names]) => ({ name: `Begins with “${name}”`, names: new Set(names) })),
    ...(rest.length && big.length ? [{ name: 'Everything else', names: new Set(rest) }] : []),
  ];
}

const codesIn = (column: Column) =>
  (column.codes ?? [])
    .flatMap((list) =>
      [...list.codes, ...list.extra].map(({ value, means }) => `${value} ${means ?? ''}`),
    )
    .join(' ');

/** Finds one column among hundreds. Search first, then groups; never five hundred rows at once. */
export function ColumnFinder({ columns, partial }: { columns: Column[]; partial: boolean }) {
  const groups = useMemo(() => groupsOf(columns), [columns]);
  const [text, setText] = useState('');
  const field = useEarly<HTMLInputElement>('', setText);
  const [group, setGroup] = useState<string | null>(null);
  const [shown, setShown] = useState(first);
  const wanted = text.toLowerCase().split(/\s+/).filter(Boolean);
  const inGroup = groups.find((item) => item.name === group);
  const found = columns.filter((column) => {
    const hay =
      `${column.name} ${column.label} ${column.says ?? ''} ${column.inside?.join(' ') ?? ''} ${codesIn(column)}`.toLowerCase();
    return (
      (!inGroup || inGroup.names.has(column.name)) && wanted.every((word) => hay.includes(word))
    );
  });
  /* A word in the column's own name says nothing about its codes, so it does not open them. */
  const unmatched = (column: Column) => {
    const own = `${column.name} ${column.label}`.toLowerCase();
    return wanted.filter((word) => !own.includes(word));
  };
  const described = columns.some((column) => column.says);
  const top = Math.max(...groups.map((item) => item.names.size), 1);
  const within = (column: Column) =>
    (wanted.length
      ? column.inside?.filter((name) => wanted.some((word) => name.toLowerCase().includes(word)))
      : column.inside) ?? [];
  return (
    <div className="two">
      <div>
        <label className="field">
          <span className="sr">Find a column</span>
          <input
            id="find-column"
            type="search"
            ref={field}
            placeholder="Find a column"
            autoComplete="off"
            onChange={(event) => {
              setText(event.target.value);
              setShown(first);
            }}
            style={{ fontSize: 'var(--size-lead)' }}
          />
        </label>
        {partial && (
          <p className="note" style={{ marginTop: 12 }}>
            The publisher may have columns it doesn’t list here.
          </p>
        )}
        {groups.length > 1 && (
          <div
            className="choices"
            role="group"
            aria-label="Column groups"
            style={{ marginTop: 24 }}
          >
            {groups.map((item) => (
              <button
                key={item.name}
                type="button"
                aria-pressed={group === item.name}
                className={group && group !== item.name ? 'off' : ''}
                onClick={() => {
                  setGroup(group === item.name ? null : item.name);
                  setShown(first);
                }}
              >
                <span>{item.name}</span>
                <span>{item.names.size}</span>
                <i style={{ '--w': `${(item.names.size / top) * 100}%` } as React.CSSProperties} />
              </button>
            ))}
          </div>
        )}
      </div>
      <div>
        <p role="status" style={{ fontSize: 'var(--size-lead)' }}>
          <b>
            {found.length === columns.length
              ? columns.length === 1
                ? 'The only column'
                : `All ${count(columns.length, 'column')}`
              : `${found.length} of ${count(columns.length, 'column')}`}
          </b>
        </p>
        {!described && (
          <p className="quiet">
            The publisher has not described any of them, so names are all there is.
          </p>
        )}
        {found.length === 0 ? (
          <div className="outcome" style={{ marginTop: 12 }}>
            <h2>No column mentions “{text}”</h2>
            <p>We looked through every column name and description{group ? ` in ${group}` : ''}.</p>
            <div className="actions">
              <button
                type="button"
                className="link strong"
                onClick={() => {
                  setText('');
                  setGroup(null);
                  if (field.current) field.current.value = '';
                }}
              >
                Show all columns
              </button>
            </div>
          </div>
        ) : (
          <ul className="rules begin" style={{ marginTop: 12 }}>
            {found.slice(0, shown).map((column) => (
              <li key={column.name}>
                <b>{column.label}</b> <span className="quiet small">{typeWords(column.type)}</span>
                {described && (
                  <p className="small">
                    {column.says ?? <span className="quiet">Not described.</span>}
                  </p>
                )}
                {within(column).length > 0 && (
                  <p className="small">
                    Holds {within(column).slice(0, 8).join(', ').toLowerCase()}
                    {within(column).length > 8 && ` and ${within(column).length - 8} more`}
                  </p>
                )}
                {column.codes?.map((list, at) => (
                  <ColumnCodes key={at} list={list} wanted={unmatched(column)} />
                ))}
                <p className="small quiet">
                  <code>{column.name}</code>
                </p>
              </li>
            ))}
          </ul>
        )}
        {found.length > shown && (
          <button type="button" className="link strong" onClick={() => setShown(shown + page)}>
            {found.length - shown > page
              ? `Show ${page} more of ${found.length}`
              : `Show the other ${found.length - shown}`}
          </button>
        )}
      </div>
    </div>
  );
}
