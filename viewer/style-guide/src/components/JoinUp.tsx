import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { columnsUsed, joinLine, withJoin, type SqlTable } from '../data/tables';
import { count } from '../data/words';
import { Copy } from './Copy';

const few = 8;

function Table({
  table,
  used,
  onColumn,
  onDrop,
}: {
  table: SqlTable;
  /** Columns the SQL already names. They come first and carry the mark. */
  used: Set<string>;
  onColumn: (name: string) => void;
  onDrop?: (() => void) | undefined;
}) {
  const [all, setAll] = useState(false);
  const sorted = [...table.columns].sort((a, b) => Number(used.has(b)) - Number(used.has(a)));
  const shown = all ? sorted : sorted.slice(0, few);
  return (
    <section className="joinup-table" aria-label={table.title}>
      <h2>
        <a href={table.href}>{table.title}</a>
      </h2>
      <p className="quiet">
        <code>{table.name}</code>
      </p>
      <ul>
        {shown.map((name) => (
          <li key={name}>
            <button
              type="button"
              className={used.has(name) ? 'on' : undefined}
              aria-label={`Put ${name} in the SQL${used.has(name) ? ', already used' : ''}`}
              onClick={() => onColumn(name)}
            >
              {name}
            </button>
          </li>
        ))}
      </ul>
      <p className="actions">
        {sorted.length > few && (
          <button type="button" className="link" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? 'Fewer columns' : `All ${sorted.length} columns`}
          </button>
        )}
        {onDrop && (
          <button type="button" className="link" onClick={onDrop}>
            Take it out
          </button>
        )}
      </p>
    </section>
  );
}

/** Tables side by side, each tied to the last by the column they share. The SQL and its answer sit under them. */
export function JoinUp({
  start,
  others,
  sql: first,
  children,
  refuse,
}: {
  start: SqlTable[];
  others: SqlTable[];
  sql: string;
  /** The answer to the SQL as it arrived. */
  children: ReactNode;
  /** What to say when the SQL changed and this place can't run it. */
  refuse: string;
}) {
  const [tables, setTables] = useState(start);
  const [sql, setSql] = useState(first);
  const [refused, setRefused] = useState(false);
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const [said, setSaid] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);
  const reply = useRef<HTMLElement>(null);
  const untouched = useRef(first);

  const change = (next: string) => {
    setSql(next);
    setRefused(false);
  };
  const add = (table: SqlTable) => {
    const line = joinLine(table);
    setTables([...tables, table]);
    setAdding(false);
    setText('');
    /* SQL that someone has edited is theirs. The line is offered under it instead. */
    if (line && sql === untouched.current) {
      const next = withJoin(sql, line);
      untouched.current = next;
      change(next);
      setSaid(`${table.title} added, and joined in the SQL`);
    } else setSaid(`${table.title} added`);
  };
  const drop = (table: SqlTable) => {
    const line = joinLine(table);
    const next = sql
      .split('\n')
      .filter((item) => item !== line)
      .join('\n');
    if (sql === untouched.current) untouched.current = next;
    setTables(tables.filter((item) => item !== table));
    change(next);
    setSaid(`${table.title} taken out`);
  };
  const put = (table: SqlTable, column: string) => {
    const name = `${table.name}.${column}`;
    const at = box.current?.selectionStart ?? sql.length;
    const end = box.current?.selectionEnd ?? at;
    change(sql.slice(0, at) + name + sql.slice(end));
    setSaid(`${name} is in the SQL`);
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(at + name.length, at + name.length);
    });
  };

  /* The reader asked for an answer, so that is where they land. The heading, not the top of the page. */
  const run = () => {
    setRefused(stale);
    if (!stale) reply.current?.focus();
  };

  const here = new Set(tables.map((table) => table.name));
  const used = (table: SqlTable) => columnsUsed(sql, table, tables);
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  /* A stated link is only useful when the table it leads from is already here. */
  const left = others
    .filter((table) => !here.has(table.name))
    .map((table): SqlTable => {
      if (!table.by || here.has(table.by.with)) return table;
      const { by: _, ...plain } = table;
      return plain;
    });
  const found = left
    .filter((table) => {
      const hay = `${table.title} ${table.name} ${table.columns.join(' ')}`.toLowerCase();
      return words.every((word) => hay.includes(word));
    })
    .sort((a, b) => Number(Boolean(b.by)) - Number(Boolean(a.by)));
  const loose = tables.filter((table) => {
    const line = joinLine(table);
    return line && !sql.includes(line);
  });
  const stale = sql !== first;

  return (
    <>
      <div className="joinup" role="group" aria-label="Tables in this SQL">
        {tables.map((table, at) => (
          <div key={table.name} className="joinup-part">
            {at > 0 && (
              <p className={table.by ? 'joinup-tie' : 'joinup-tie stop'}>
                {table.by ? (
                  <>
                    share <b>{table.by.here}</b>
                    {table.by.with !== tables[at - 1]?.name && ` with ${table.by.with}`}
                  </>
                ) : (
                  'no stated link'
                )}
              </p>
            )}
            <Table
              table={table}
              used={used(table)}
              onColumn={(name) => put(table, name)}
              onDrop={at > 0 ? () => drop(table) : undefined}
            />
          </div>
        ))}
      </div>
      <div className="joinup-add">
        {!adding ? (
          <button type="button" className="link strong" onClick={() => setAdding(true)}>
            Add another table
          </button>
        ) : (
          <section aria-label="Add another table">
            <label className="field">
              <span className="sr">Find a table by name or column</span>
              <input
                type="search"
                autoFocus
                autoComplete="off"
                placeholder="Find a table by name or column"
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
            </label>
            <p className="quiet" role="status">
              {found.length
                ? `${count(found.length, 'table')}. Those with a stated link come first`
                : `No other table here has “${text.trim()}” in its name or columns`}
            </p>
            <ul className="rules begin">
              {found.slice(0, 5).map((table) => (
                <li key={table.name} className="joinup-choice">
                  <span>
                    <b>{table.title}</b>
                    <br />
                    <span className="quiet">
                      {table.by
                        ? `Shares ${table.by.here} with ${table.by.with}`
                        : 'No stated link. You write the join'}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="link strong"
                    aria-label={`Add ${table.title}`}
                    onClick={() => add(table)}
                  >
                    Add
                  </button>
                </li>
              ))}
            </ul>
            <button type="button" className="link" onClick={() => setAdding(false)}>
              Close the list
            </button>
          </section>
        )}
        <p className="sr" role="status">
          {said}
        </p>
      </div>
      <div className="joinup-work">
        <section>
          <h2 className="lesser">The SQL</h2>
          <textarea
            ref={box}
            className="code"
            aria-label="SQL across these tables"
            spellCheck={false}
            autoCapitalize="off"
            rows={sql.split('\n').length + 1}
            value={sql}
            onChange={(event) => change(event.target.value)}
          />
          {loose.map((table) => (
            <div key={table.name} className="joinup-line">
              <p>
                To bring in {table.title}, add this line under <code>FROM</code>
              </p>
              <code>{joinLine(table)}</code>
              <Copy text={joinLine(table) ?? ''} label="Copy the line" />
            </div>
          ))}
          <div className="actions" style={{ marginTop: 12 }}>
            <button type="button" className="main" onClick={run}>
              Run it
            </button>
            {stale && (
              <button
                type="button"
                className="link strong"
                onClick={() => {
                  untouched.current = first;
                  setTables(start);
                  change(first);
                  setSaid('The first SQL is back');
                }}
              >
                Start again
              </button>
            )}
            <Copy text={sql} label="Copy the SQL" />
          </div>
          {refused && (
            <p role="alert" className="read" style={{ marginTop: 16 }}>
              {refuse}
            </p>
          )}
        </section>
        <section
          ref={reply}
          tabIndex={-1}
          aria-label="Answer"
          className={stale ? 'joinup-answer stale' : 'joinup-answer'}
        >
          {stale && (
            <p className="joinup-stale" role="status">
              <b>You have changed the SQL since this answer.</b> Run it to get a new one.
            </p>
          )}
          {children}
        </section>
      </div>
    </>
  );
}
