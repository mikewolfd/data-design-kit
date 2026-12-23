import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { columnsUsed, joinLine, reads, withColumn, withJoin, type SqlTable } from '../data/tables';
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
  const [chosen, setChosen] = useState(start);
  const [sql, setSql] = useState(first);
  const [refused, setRefused] = useState(false);
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const [said, setSaid] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);
  const reply = useRef<HTMLElement>(null);
  const untouched = useRef(first);
  const opener = useRef<HTMLButtonElement>(null);
  /* Until someone puts the cursor in the box, its place there means nothing. */
  const placed = useRef(false);

  const here = new Set(chosen.map((table) => table.name));
  /* A stated link only holds while the table it leads from is here. Taking that one out loosens the rest. */
  const tied = (table: SqlTable): SqlTable => {
    if (!table.by || here.has(table.by.with)) return table;
    const { by: _, ...plain } = table;
    return plain;
  };
  const tables = chosen.map(tied);

  const change = (next: string) => {
    setSql(next);
    setRefused(false);
  };
  const original = (name: string) => [...start, ...others].find((table) => table.name === name);
  const land = () => requestAnimationFrame(() => opener.current?.focus());
  const add = (name: string) => {
    const table = original(name);
    if (!table) return;
    const line = joinLine(tied(table));
    setChosen([...chosen, table]);
    setAdding(false);
    setText('');
    land();
    /* SQL that someone has edited is theirs. The line is offered under it instead. */
    if (line && sql === untouched.current && !reads(sql, name)) {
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
    setChosen(chosen.filter((item) => item.name !== table.name));
    land();
    /* The line goes only when it was put there for them and nothing else needs the table. */
    if (sql === untouched.current && !reads(next, table.name)) {
      untouched.current = next;
      change(next);
      setSaid(`${table.title} taken out, here and in the SQL`);
    } else setSaid(`${table.title} taken out. The SQL has not changed`);
  };
  const put = (table: SqlTable, column: string) => {
    const name = `${table.name}.${column}`;
    setSaid(`${name} is in the SQL`);
    if (!placed.current || !box.current) return change(withColumn(sql, name));
    const { selectionStart: at, selectionEnd: end } = box.current;
    const text = `${/\w$/.test(sql.slice(0, at)) ? ' ' : ''}${name}`;
    change(sql.slice(0, at) + text + sql.slice(end));
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(at + text.length, at + text.length);
    });
  };

  /* The reader asked for an answer, so that is where they land. The heading, not the top of the page. */
  const run = () => {
    setRefused(stale);
    if (!stale) reply.current?.focus();
  };

  const used = (table: SqlTable) => columnsUsed(sql, table, tables);
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const left = [...start.slice(1), ...others].filter((table) => !here.has(table.name)).map(tied);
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
  const absent = [...start, ...others].filter(
    (table) => !here.has(table.name) && reads(sql, table.name),
  );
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
          <button
            type="button"
            ref={opener}
            className="link strong"
            onClick={() => setAdding(true)}
          >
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
                    onClick={() => add(table.name)}
                  >
                    Add
                  </button>
                </li>
              ))}
            </ul>
            <button
              type="button"
              className="link"
              onClick={() => {
                setAdding(false);
                land();
              }}
            >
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
            onPointerUp={() => {
              placed.current = true;
            }}
            onKeyUp={({ key }) => {
              /* Tabbing into the box is passing by, not choosing a place in it. */
              if (key !== 'Tab' && key !== 'Shift') placed.current = true;
            }}
            onChange={(event) => change(event.target.value)}
          />
          {absent.map((table) => (
            <div key={table.name} className="joinup-line stop" role="status">
              <p>
                <b>The SQL still reads {table.title}, which isn’t one of the tables above.</b> Add
                it, or take <code>{table.name}</code> out of the SQL.
              </p>
              <button type="button" className="link strong" onClick={() => add(table.name)}>
                Add {table.title}
              </button>
            </div>
          ))}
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
                  setChosen(start);
                  placed.current = false;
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
