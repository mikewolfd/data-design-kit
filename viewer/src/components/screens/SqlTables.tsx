import { useEffect, useRef, useState } from 'react';
import { Copy } from '../../../style-guide/src/components/Copy';
import { useEarly } from '../../../style-guide/src/components/useEarly';
import { request } from '../../lib/client';
import type { Entry } from '../../lib/screens/compact';
import { datasetHref, keyOf } from '../../lib/screens/links';
import { count } from '../../lib/screens/names';
import { inSql, joinLine, mostTables, type Near, type SqlTable } from '../../lib/screens/tables';
import { trackAction } from '../../lib/telemetry';

const page = 6;
type Used = { name: string; key: string; title: string; columns?: string[]; added: boolean };

/** Which tables the SQL can use, what each is called there, and a way to add others from the same catalog. */
export function SqlTables({
  catalog,
  base,
  main,
  releases,
  added,
  near,
  sql,
  busy,
  onAdd,
  onDrop,
}: {
  catalog: string;
  /** The tables the question came with. */
  base: { name: string; key: string; title: string }[];
  /** The name in the SQL of the table this page is about, which stated links start from. */
  main?: string | undefined;
  /** The release of each table the question came with, where one is stated. */
  releases: (string | undefined)[];
  added: SqlTable[];
  near: Near[];
  sql: string;
  /** The table being added now. */
  busy: string | undefined;
  onAdd: (alias: string) => void;
  onDrop: (name: string) => void;
}) {
  const [entries, setEntries] = useState<Entry[]>();
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const field = useEarly<HTMLInputElement>('', setText);
  const [shown, setShown] = useState(page);

  const opener = useRef<HTMLButtonElement>(null);
  const before = useRef(added.length);
  const arrived = useRef(false);
  /* The list has done its job once a table arrives. Leaving the search there would say that nothing matches. */
  useEffect(() => {
    const more = added.length > before.current;
    before.current = added.length;
    if (!more || !open) return;
    arrived.current = true;
    setOpen(false);
    setText('');
    setShown(page);
  }, [added.length, open]);
  useEffect(() => {
    if (open || !arrived.current) return;
    arrived.current = false;
    opener.current?.focus();
  }, [open]);

  const fetchAll = () => {
    setFailed(false);
    request<{ entries: Entry[] }>(
      `/api/catalogs/${encodeURIComponent(catalog)}/entries`,
      AbortSignal.timeout(20_000),
    ).then(
      (found) => setEntries(found.entries),
      () => setFailed(true),
    );
  };
  useEffect(fetchAll, [catalog]);

  const about = new Map(entries?.map((entry) => [entry.id, entry]));
  const links = new Map(near.map((item) => [item.key, item]));
  const used: Used[] = [
    ...base.map((table): Used => {
      const columns = about.get(table.key)?.columns;
      return { ...table, ...(columns ? { columns } : {}), added: false };
    }),
    ...added.map((table) => ({ ...table, key: keyOf(catalog, table.alias), added: true })),
  ];
  const here = new Set(used.map((table) => table.key));
  const wanted = text.toLowerCase().split(/\s+/).filter(Boolean);
  const others = (entries ?? []).filter((entry) => entry.rows && !here.has(entry.id));
  /* Tables that are stated to join come first, because those are the ones worth adding. */
  const found = others
    .filter((entry) => {
      const hay = `${entry.title} ${entry.id} ${entry.columns.join(' ')}`.toLowerCase();
      return wanted.every((word) => hay.includes(word));
    })
    .sort((a, b) => Number(links.has(b.id)) - Number(links.has(a.id)));
  /* The page may show an older version, while an added table is always the current one. */
  const all = new Set([...releases, ...added.map((table) => table.binding.releaseId)]);

  return (
    <div className="sql-tables">
      <h3>Tables this SQL can use</h3>
      <ul className="rules begin">
        {used.map((table) => {
          const link = table.added ? links.get(table.key) : undefined;
          const line = link && main ? joinLine(main, table.name, link) : undefined;
          return (
            <li key={table.name}>
              <div className="sql-table">
                <span>
                  <code>{inSql(table.name)}</code>{' '}
                  <a href={datasetHref(table.key)}>{table.title}</a>
                </span>
                {table.added && (
                  <button
                    type="button"
                    className="link"
                    aria-label={`Remove ${table.title}`}
                    onClick={() => onDrop(table.name)}
                  >
                    Remove
                  </button>
                )}
              </div>
              {line && !sql.includes(line) && (
                <p className="sql-join">
                  <span className="quiet">The publisher says to match them like this</span>
                  <code>{line}</code>
                  <Copy
                    text={line}
                    label="Copy"
                    onCopy={() =>
                      trackAction({
                        surface: 'ask',
                        routeTemplate: '/ask',
                        itemId: table.key,
                        actionName: 'copy_sql',
                      })
                    }
                  />
                </p>
              )}
              {table.columns && table.columns.length > 0 && (
                <details className="more">
                  <summary>{count(table.columns.length, 'column')}</summary>
                  <p className="read">
                    {table.columns.map((column, at) => (
                      <span key={column}>
                        {at > 0 && ', '}
                        <code>{inSql(column)}</code>
                      </span>
                    ))}
                  </p>
                </details>
              )}
            </li>
          );
        })}
      </ul>
      {added.length > 0 && all.size > 1 && (
        <p className="read">
          These tables may come from different versions, so their rows may not match.
        </p>
      )}
      {!open ? (
        used.length < mostTables &&
        (!entries || others.length > 0) && (
          <button type="button" ref={opener} className="link strong" onClick={() => setOpen(true)}>
            Add a table
          </button>
        )
      ) : (
        <div className="sql-add">
          <label className="field">
            <span className="sr">Find a table in this catalog</span>
            <input
              type="search"
              ref={field}
              autoComplete="off"
              autoFocus
              placeholder="Find a table by name or column"
              onChange={(event) => {
                setText(event.target.value);
                setShown(page);
              }}
            />
          </label>
          {failed ? (
            <p role="alert">
              The list of tables didn’t open.{' '}
              <button type="button" className="link strong" onClick={fetchAll}>
                Try again
              </button>
            </p>
          ) : !entries ? (
            <p role="status">Opening the list of tables</p>
          ) : (
            <>
              <p className="quiet" role="status">
                {found.length
                  ? wanted.length
                    ? `${count(found.length, 'table')} found`
                    : `${count(found.length, 'other table')} this site can read`
                  : wanted.length
                    ? `No other table here has “${text.trim()}” in its name or columns`
                    : 'Every table this site can read is already here'}
              </p>
              <ul className="rules begin">
                {found.slice(0, shown).map((entry) => (
                  <li key={entry.id} className="sql-table">
                    <span>
                      <b>{entry.title}</b>
                      <br />
                      <span className="quiet">
                        {links.has(entry.id)
                          ? `Joins by ${links.get(entry.id)!.there.join(' and ')}`
                          : (entry.row ?? count(entry.columns.length, 'column'))}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="link strong"
                      aria-label={`Add ${entry.title}`}
                      disabled={busy !== undefined || used.length >= mostTables}
                      onClick={() => onAdd(entry.id.slice(catalog.length + 1))}
                    >
                      {busy === entry.id.slice(catalog.length + 1) ? 'Adding' : 'Add'}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="actions">
            {found.length > shown && (
              <button type="button" className="link strong" onClick={() => setShown(shown + 12)}>
                Show {Math.min(12, found.length - shown)} more
              </button>
            )}
            <button type="button" className="link" onClick={() => setOpen(false)}>
              Close the list
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
