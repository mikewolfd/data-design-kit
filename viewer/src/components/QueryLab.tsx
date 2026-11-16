import { useEffect, useId, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import type {
  CatalogField,
  CatalogSnapshot,
  ExactBinding,
  QueryResult,
  SqlRequest,
} from '../domain/types';
import { request } from '../lib/client';
import { downloadJson, selectedVersion, titleOf, versionsOf } from '../lib/display';
import { isRecordResource } from '../lib/content';
import { representationChoices, versionChoices } from '../lib/choice-labels';
import { quotedSqlTable, sqlResultExport, sqlResultMatches } from '../lib/sql-results';
import { BlankValuesHelp, Notice, Raw } from './Primitives';
import { ResultTable } from './DataPanel';
import { EvidenceRecord } from './EvidenceRecord';

type Selection = { versionId: string; representationId: string };

function compactColumnType(field: CatalogField): string {
  const phys = typeof field.physicalType === 'string' ? field.physicalType.toUpperCase() : '';
  const log = typeof field.logicalType === 'string' ? field.logicalType.toLowerCase() : '';
  if (phys.startsWith('STRUCT') && phys.endsWith('[]')) return 'struct[]';
  if (phys.endsWith('[]') || log === 'array') return 'array';
  if (phys === 'BIGINT') return 'int64';
  if (phys === 'INTEGER' || phys === 'SMALLINT') return 'int32';
  if (phys.startsWith('DECIMAL') || phys === 'DOUBLE') return 'num';
  if (phys === 'BOOLEAN' || log === 'boolean') return 'bool';
  if (phys === 'DATE' || log === 'date') return 'date';
  if (phys.includes('TIMESTAMP') || log === 'timestamp') return 'ts';
  if (phys === 'JSON' || log === 'object') return 'json';
  if (log === 'integer') return 'int';
  if (log === 'number') return 'num';
  return log || 'str';
}

export function QueryLab({
  snapshot,
  initialBinding,
  active = true,
}: {
  snapshot: CatalogSnapshot;
  initialBinding?: ExactBinding;
  active?: boolean;
}) {
  const [sql, setSql] = useState('');
  const [limit, setLimit] = useState(25);
  const [selections, setSelections] = useState<Record<string, Selection>>(() =>
    initialBinding ? { [initialBinding.datasetId]: initialBinding } : {},
  );
  const [tablePickerOpen, setTablePickerOpen] = useState(true);
  const [tableSearch, setTableSearch] = useState('');
  const [message, setMessage] = useState('');
  const [undo, setUndo] = useState<{
    sql: string;
    limit: number;
    selections: Record<string, Selection>;
  }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [received, setReceived] = useState<{
    request: SqlRequest;
    result: QueryResult;
    sqlSha256: string;
  }>();
  const controller = useRef<AbortController>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const editorSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const outcome = useRef<HTMLDivElement>(null);
  const didAutoInit = useRef(false);
  const editorId = useId();
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (!active && loading) {
      controller.current?.abort();
      setLoading(false);
      setMessage(
        'Stopped waiting for the query when you left this view. Its native outcome may be unknown; your draft is retained.',
      );
    }
  }, [active, loading]);
  useEffect(() => {
    if (activeRef.current && (received || error)) outcome.current?.focus();
  }, [received, error]);
  const tables = snapshot.catalog.datasets.filter(
    (dataset) => versionsOf(snapshot, dataset).length,
  );

  // Pre-bind an available dataset/version and starter SQL on client mount while keeping SSR deterministic.
  useEffect(() => {
    if (didAutoInit.current || !snapshot.capabilities.sql || !tables.length) return;
    didAutoInit.current = true;

    if (initialBinding) {
      const targetDataset = tables.find((d) => d.id === initialBinding.datasetId);
      if (!targetDataset) return;
      let repId = initialBinding.representationId;
      if (!repId && initialBinding.versionId) {
        const reps = snapshot.catalog.representations.filter(
          (r) => r.version === initialBinding.versionId && isRecordResource(snapshot, r),
        );
        const availRep = reps.find((r) => r.availability === 'available') ?? reps[0];
        if (availRep) {
          repId = availRep.id;
          setSelections((old) => ({
            ...old,
            [targetDataset.id]: { versionId: initialBinding.versionId, representationId: repId },
          }));
        }
      }
      if (repId && !sql.trim()) {
        setSql(`SELECT *\nFROM ${quotedSqlTable(targetDataset.alias)}\nLIMIT 25`);
      }
      return;
    }

    if (sql.trim() || Object.keys(selections).length > 0) return;

    let chosen:
      | { dataset: (typeof tables)[number]; versionId: string; representationId: string }
      | undefined;
    for (const candidate of tables) {
      const vers = versionsOf(snapshot, candidate);
      const pref = selectedVersion(snapshot, candidate) ?? vers[0];
      if (!pref) continue;
      const reps = snapshot.catalog.representations.filter(
        (r) => r.version === pref.id && isRecordResource(snapshot, r),
      );
      const avail = reps.find((r) => r.availability === 'available');
      if (avail) {
        chosen = { dataset: candidate, versionId: pref.id, representationId: avail.id };
        break;
      }
    }
    if (!chosen) {
      for (const candidate of tables) {
        const vers = versionsOf(snapshot, candidate);
        const pref = selectedVersion(snapshot, candidate) ?? vers[0];
        if (!pref) continue;
        const rep = snapshot.catalog.representations.find((r) => r.version === pref.id);
        if (rep) {
          chosen = { dataset: candidate, versionId: pref.id, representationId: rep.id };
          break;
        }
      }
    }
    if (chosen) {
      setSelections({
        [chosen.dataset.id]: {
          versionId: chosen.versionId,
          representationId: chosen.representationId,
        },
      });
      setSql(`SELECT *\nFROM ${quotedSqlTable(chosen.dataset.alias)}\nLIMIT 25`);
    }
  }, [snapshot, tables.length, initialBinding]);

  const bindings: Record<string, ExactBinding> = {};
  for (const dataset of tables) {
    const selection = selections[dataset.id];
    if (selection?.versionId && selection.representationId)
      bindings[dataset.alias] = { datasetId: dataset.id, ...selection };
  }
  const current: SqlRequest = {
    catalogId: snapshot.id,
    catalogSha256: snapshot.identity.catalogSha256,
    sql,
    bindings,
    limit,
  };
  const visibleTables = useMemo(() => {
    const filtered = tables.filter((dataset) =>
      `${titleOf(dataset)} ${dataset.alias}`.toLowerCase().includes(tableSearch.toLowerCase()),
    );
    return [...filtered].sort((a, b) => {
      const aActive = selections[a.id]?.versionId && selections[a.id]?.representationId ? 0 : 1;
      const bActive = selections[b.id]?.versionId && selections[b.id]?.representationId ? 0 : 1;
      return aActive - bActive;
    });
  }, [tables, tableSearch, selections]);
  const incomplete = Object.values(selections).some(
    (item) => item.versionId && !item.representationId,
  );
  const result =
    received && JSON.stringify(received.request) === JSON.stringify(current)
      ? received.result
      : undefined;

  function edit() {
    setError('');
    setReceived(undefined);
    setMessage('');
  }
  function insertIdentifier(identifier: string, kind: 'table' | 'column' = 'table') {
    const input = editor.current;
    const activeInEditor = Boolean(input && document.activeElement === input);
    const rawStart = activeInEditor
      ? (input?.selectionStart ?? sql.length)
      : (editorSelectionRef.current?.start ?? sql.length);
    const rawEnd = activeInEditor
      ? (input?.selectionEnd ?? rawStart)
      : (editorSelectionRef.current?.end ?? rawStart);
    const start = Math.max(0, Math.min(rawStart, sql.length));
    const end = Math.max(start, Math.min(rawEnd, sql.length));
    const name = quotedSqlTable(identifier);
    const beforeChar = start > 0 ? sql[start - 1] : '';
    const afterChar = end < sql.length ? sql[end] : '';
    const prefix = beforeChar && !/[\s,(.]/.test(beforeChar) ? ' ' : '';
    const suffix = afterChar && !/[\s,).]/.test(afterChar) ? ' ' : '';
    const inserted = `${prefix}${name}${suffix}`;
    const caret = start + prefix.length + name.length;
    setUndo({ sql, limit, selections });
    edit();
    setSql(sql.slice(0, start) + inserted + sql.slice(end));
    editorSelectionRef.current = { start: caret, end: caret };
    setMessage(
      kind === 'table'
        ? `Inserted ${identifier}. Choose its exact data version if it is not included yet.`
        : `Inserted column ${name} at cursor.`,
    );
    requestAnimationFrame(() => {
      input?.focus();
      input?.setSelectionRange(caret, caret);
    });
  }
  function startQuery(datasetId: string, alias: string) {
    setUndo({ sql, limit, selections });
    edit();
    setSql(`SELECT *\nFROM ${quotedSqlTable(alias)}\nLIMIT 25`);
    editorSelectionRef.current = null;
    setLimit(25);
    let selected =
      selections[datasetId] ||
      (initialBinding?.datasetId === datasetId ? initialBinding : undefined);
    if (!selected) {
      const target = tables.find((d) => d.id === datasetId);
      if (target) {
        const vers = versionsOf(snapshot, target);
        const pref = selectedVersion(snapshot, target) ?? (vers.length === 1 ? vers[0] : undefined);
        if (pref) {
          const reps = snapshot.catalog.representations.filter(
            (r) => r.version === pref.id && isRecordResource(snapshot, r),
          );
          const avail = reps.find((r) => r.availability === 'available') ?? (reps.length === 1 ? reps[0] : undefined);
          if (avail) selected = { versionId: pref.id, representationId: avail.id };
        }
      }
    }
    setSelections(selected ? { [datasetId]: selected } : {});
    setMessage(
      selected?.versionId && selected.representationId
        ? `Started a new query for ${alias}. You can undo this replacement.`
        : `Started a new query for ${alias}. Choose ${selected?.versionId ? 'a resource' : 'a data version'} before running it. You can undo this replacement.`,
    );
    if (!selected?.versionId || !selected.representationId) setTablePickerOpen(true);
    editor.current?.focus();
  }
  async function run(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      !active ||
      !snapshot.capabilities.sql ||
      !sql.trim() ||
      !Object.keys(bindings).length ||
      incomplete ||
      loading
    )
      return;
    const abort = new AbortController();
    controller.current?.abort();
    controller.current = abort;
    setLoading(true);
    setMessage('');
    setError('');
    setReceived(undefined);
    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sql));
      const sqlSha256 = [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
      const value = await request<QueryResult>('/api/sql', abort.signal, current);
      if (abort.signal.aborted || !activeRef.current || controller.current !== abort) return;
      if (!sqlResultMatches(snapshot, current, value, sqlSha256))
        throw new Error(
          'The response does not match the submitted SQL and selected inputs. Run the query again to retry.',
        );
      setReceived({ request: current, result: value, sqlSha256 });
    } catch (cause) {
      if (!abort.signal.aborted && activeRef.current && controller.current === abort)
        setError((cause as Error).message);
    } finally {
      if (!abort.signal.aborted && controller.current === abort) setLoading(false);
    }
  }

  if (!snapshot.capabilities.sql)
    return (
      <Notice title="Query lab is not connected">
        This catalog has no adapter for custom SQL. Publisher-authored queries remain under Related
        data.
      </Notice>
    );

  return (
    <section className="query-lab" aria-label="Query lab">
      <div className="section-heading">
        <h2>Query lab</h2>
        <span className="muted">Read-only · up to 100 rows</span>
      </div>
      <p className="muted">
        Choose a data version for each table you need, then query those exact inputs.
      </p>
      <div className="query-workspace">
        <div className="query-main">
          <form onSubmit={run} className="query-editor">
            <label htmlFor={editorId}>SQL query</label>
            <textarea
              id={editorId}
              ref={editor}
              value={sql}
              placeholder={'SELECT *\nFROM "table_name"\nLIMIT 25'}
              maxLength={32768}
              spellCheck={false}
              aria-describedby={`${editorId}-help`}
              disabled={loading}
              onSelect={(event) => {
                editorSelectionRef.current = {
                  start: event.currentTarget.selectionStart,
                  end: event.currentTarget.selectionEnd,
                };
              }}
              onChange={(event) => {
                editorSelectionRef.current = {
                  start: event.currentTarget.selectionStart,
                  end: event.currentTarget.selectionEnd,
                };
                edit();
                setSql(event.target.value);
              }}
            />
            <div className="query-actions">
              <button
                className="button primary"
                type="submit"
                disabled={loading || !sql.trim() || !Object.keys(bindings).length || incomplete}
              >
                {loading ? 'Running query…' : 'Run SQL query'} <span aria-hidden="true">↗</span>
              </button>
              <label className="query-limit">
                Row limit
                <input
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  value={Number.isFinite(limit) ? limit : ''}
                  disabled={loading}
                  onChange={(event) => {
                    edit();
                    const raw = event.currentTarget.value;
                    if (raw === '') {
                      setLimit(25);
                      return;
                    }
                    const next = event.currentTarget.valueAsNumber;
                    if (Number.isFinite(next)) setLimit(next);
                  }}
                />
              </label>
            </div>
            <p id={`${editorId}-help`} className="muted">
              Empty results are valid. A refusal or an unknown outcome stays visible. Choosing a
              table here does not establish source completeness.
            </p>
            <p className="muted">
              {Object.keys(bindings).length} tables selected
              {incomplete ? ' · Choose a resource for every included version.' : '.'}
              {!!Object.keys(bindings).length && ` ${Object.keys(bindings).join(', ')}`}
            </p>
            {undo && (
              <button
                type="button"
                disabled={loading}
                onClick={() => {
                  edit();
                  setSql(undo.sql);
                  setLimit(undo.limit);
                  setSelections(undo.selections);
                  setUndo(undefined);
                  setMessage('Previous query and input choices restored.');
                }}
              >
                Undo query edit
              </button>
            )}
            {message && <p role="status">{message}</p>}
          </form>
          <div
            ref={outcome}
            className="query-outcome"
            tabIndex={-1}
            role="region"
            aria-label="Query outcome"
          >
            {error && (
              <Notice title="Query needs attention" kind="error">
                {error}
              </Notice>
            )}
            <div role="status" aria-live="polite">
              {loading
                ? 'Running the submitted query…'
                : result?.status === 'ok'
                  ? `${result.returned} query results`
                  : ''}
            </div>
            {result && result.status !== 'ok' && (
              <Notice
                title={
                  result.status === 'unknown'
                    ? 'Query request outcome is unknown'
                    : 'Query results were not loaded'
                }
              >
                {result.reason ||
                  (result.status === 'unknown'
                    ? 'The request did not establish an outcome.'
                    : 'The connected reader refused this request.')}
                <Raw
                  value={{ status: result.status, reason: result.reason, attempt: result.attempt }}
                  label="Query outcome details"
                />
              </Notice>
            )}
            {result?.attempt && (
              <EvidenceRecord
                snapshot={snapshot}
                record={result.attempt}
                label="Inspect viewer query request"
              />
            )}
            {result?.status === 'ok' && received && (
              <section className="query-results" aria-label="SQL query results">
                <div className="result-bar">
                  <span>Results for the selected inputs</span>
                  <button
                    onClick={() => {
                      try {
                        downloadJson(
                          'ddk-sql-result.json',
                          sqlResultExport(snapshot, received.request, result, received.sqlSha256),
                        );
                      } catch (cause) {
                        setError((cause as Error).message);
                      }
                    }}
                  >
                    Download SQL and results (JSON) ↓
                  </button>
                </div>
                <BlankValuesHelp />
                {result.rows.length ? (
                  <ResultTable
                    rows={result.rows}
                    columns={result.columns}
                    caption="Results of the submitted SQL against the selected exact inputs"
                  />
                ) : (
                  <Notice title="No matching results">
                    This query completed with no matches for the selected inputs.
                  </Notice>
                )}
                <Raw
                  value={{
                    catalog: snapshot.identity,
                    request: received.request,
                    execution: result.execution,
                  }}
                  label="SQL, input versions and execution evidence"
                />
                {result.execution?.kind === 'owner' && result.execution.record && (
                  <EvidenceRecord
                    snapshot={snapshot}
                    record={result.execution.record}
                    label="Inspect native SQL query receipt"
                  />
                )}
              </section>
            )}
          </div>
        </div>
        <aside className="query-tables" aria-label="Query tables">
          <details
            open={tablePickerOpen}
            onToggle={(event) => setTablePickerOpen(event.currentTarget.open)}
          >
            <summary>Tables &amp; columns · {Object.keys(bindings).length} selected</summary>
            <label className="stack-label">
              Find a table
              <input
                type="search"
                placeholder="Filter tables…"
                value={tableSearch}
                onChange={(event) => setTableSearch(event.target.value)}
              />
            </label>
            <div className="query-table-list">
              {tables.length ? (
                visibleTables.map((dataset) => {
                  const versions = versionsOf(snapshot, dataset);
                  const selection = selections[dataset.id];
                  const representations = snapshot.catalog.representations.filter(
                    (item) => item.version === selection?.versionId,
                  );
                  const columns = snapshot.definitions[dataset.alias]?.properties ?? [];
                  const isBound = Boolean(selection?.versionId && selection?.representationId);
                  return (
                    <div
                      className={`query-table${isBound ? ' is-bound' : ''}`}
                      key={dataset.id}
                    >
                      <div className="query-table-head">
                        <h3>{titleOf(dataset)}</h3>
                        {isBound && <span className="query-bound-pill">Active</span>}
                      </div>
                      <code>{dataset.alias}</code>
                      <label>
                        Data version for {dataset.alias}
                        <select
                          value={selection?.versionId ?? ''}
                          disabled={loading}
                          onChange={(event) => {
                            edit();
                            const versionId = event.target.value;
                            const resources = snapshot.catalog.representations.filter(
                              (item) => item.version === versionId,
                            );
                            const avail =
                              resources.find(
                                (item) =>
                                  item.availability === 'available' &&
                                  isRecordResource(snapshot, item),
                              ) ?? (resources.length === 1 ? resources[0] : undefined);
                            setSelections((old) => ({
                              ...old,
                              [dataset.id]: {
                                versionId,
                                representationId: avail?.id ?? '',
                              },
                            }));
                          }}
                        >
                          <option value="">Not included</option>
                          {versionChoices(snapshot, dataset, versions).map((option) => (
                            <option value={option.id} key={option.id}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      {selection?.versionId && (
                        <label>
                          Resource for {dataset.alias}
                          <select
                            value={selection.representationId}
                            disabled={loading}
                            onChange={(event) => {
                              edit();
                              setSelections((old) => ({
                                ...old,
                                [dataset.id]: {
                                  ...selection,
                                  representationId: event.target.value,
                                },
                              }));
                            }}
                          >
                            <option value="">Choose a resource</option>
                            {representationChoices(dataset, representations).map((option) => (
                              <option value={option.id} key={option.id}>
                                {option.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <div className="query-table-actions">
                        <button
                          type="button"
                          className="text-button"
                          disabled={loading}
                          onClick={() => insertIdentifier(dataset.alias, 'table')}
                        >
                          Insert table name
                        </button>
                        <button
                          type="button"
                          className="text-button"
                          disabled={loading}
                          onClick={() => startQuery(dataset.id, dataset.alias)}
                        >
                          {sql.trim() ? 'Replace with new query' : 'Start query'}
                        </button>
                      </div>
                      {columns.length > 0 && (
                        <div className="query-columns-block">
                          <div className="query-columns-title">
                            <span>Columns &amp; types ({columns.length})</span>
                            <small className="muted">Click to insert</small>
                          </div>
                          {isBound || visibleTables.length <= 4 ? (
                            <ul className="query-columns-list">
                              {columns.map((field) => (
                                <li key={field.name}>
                                  <button
                                    type="button"
                                    className="query-column-btn"
                                    disabled={loading}
                                    title={
                                      field.description
                                        ? `${field.description} — click to insert ${quotedSqlTable(field.name)}`
                                        : `Insert ${quotedSqlTable(field.name)}`
                                    }
                                    onClick={() => insertIdentifier(field.name, 'column')}
                                  >
                                    <code>{field.name}</code>
                                    <span className="query-column-type">
                                      {compactColumnType(field)}
                                    </span>
                                  </button>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <details>
                              <summary>Show {columns.length} columns &amp; types</summary>
                              <ul className="query-columns-list">
                                {columns.map((field) => (
                                  <li key={field.name}>
                                    <button
                                      type="button"
                                      className="query-column-btn"
                                      disabled={loading}
                                      title={`Insert ${quotedSqlTable(field.name)}`}
                                      onClick={() => insertIdentifier(field.name, 'column')}
                                    >
                                      <code>{field.name}</code>
                                      <span className="query-column-type">
                                        {compactColumnType(field)}
                                      </span>
                                    </button>
                                  </li>
                                ))}
                              </ul>
                            </details>
                          )}
                        </div>
                      )}
                      <details>
                        <summary>Exact input identifiers</summary>
                        <Raw
                          value={{
                            datasetId: dataset.id,
                            versionId: selection?.versionId || null,
                            representationId: selection?.representationId || null,
                          }}
                          label="Exact input identifiers"
                        />
                      </details>
                    </div>
                  );
                })
              ) : (
                <p className="muted">No data versions are listed in this catalog.</p>
              )}
              {!visibleTables.length && <p className="muted">No tables match this search.</p>}
            </div>
          </details>
        </aside>
      </div>
    </section>
  );
}
