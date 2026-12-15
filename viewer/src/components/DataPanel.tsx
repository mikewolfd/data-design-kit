import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  CatalogDataset,
  CatalogSnapshot,
  CatalogVersion,
  ExactObject,
  QueryResult,
  ReadResult,
  ReadRequest,
  SqlRequest,
} from '../domain/types';
import { exactObjectField, isExactNumber } from '../domain/exact';
import { request } from '../lib/client';
import { downloadJson, jsonInput, releaseFor, textValue } from '../lib/display';
import { quotedSqlTable, sqlResultMatches } from '../lib/sql-results';
import { Badge, Notice, Raw, Section, BlankValuesHelp } from './Primitives';
import { EvidenceRecord } from './EvidenceRecord';
import { representationChoices } from '../lib/choice-labels';
import {
  ResourceDetails,
  ResultContext,
  pageExport,
  readResultMatches,
  resourceRecordAccess,
  resultCaption,
  sameReadRequest,
} from '../features/resource-details';
import { AttributionContext, Cautions, DateContext } from '../features/dataset-context';
import { PreparedViews } from '../features/prepared-view';
import { publisherMetadata } from '../features/publisher-metadata';
import { extractReadPresets, isCompositeDeclaredField, type ReadPreset } from '../domain/read-presets';
import { AvailabilityPanel } from './AvailabilityPanel';

export { ResultTable } from './ResultTable';
import { ResultTable } from './ResultTable';
import { RelatedRecords } from './RelatedRecords';
import { RecordPresentation } from './WorkflowQuery';

function scalarDisplayText(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  if (isExactNumber(value)) return value.$number;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const str = String(value).trim();
    return str || undefined;
  }
  return undefined;
}

function escapeSqlString(value: string): string {
  return value.replaceAll("'", "''");
}

function defaultRepresentationId(
  snapshot: CatalogSnapshot,
  dataset: CatalogDataset,
  version: CatalogVersion | undefined,
  reps: CatalogSnapshot['catalog']['representations'],
  initialRepresentationId?: string,
): string {
  if (initialRepresentationId && reps.some((r) => r.id === initialRepresentationId)) {
    return initialRepresentationId;
  }
  if (version) {
    const available = reps.find(
      (r) => resourceRecordAccess(snapshot, dataset, version, r) === 'available',
    );
    if (available) return available.id;
  }
  return reps.length === 1 ? reps[0].id : '';
}

export function DataPanel({
  snapshot,
  dataset,
  version,
  releaseId,
  initialRepresentationId,
  onShowMetadata,
  active = true,
}: {
  snapshot: CatalogSnapshot;
  dataset: CatalogDataset;
  version?: CatalogVersion;
  releaseId?: string;
  initialRepresentationId?: string;
  onShowMetadata?: (tab: 'Evidence' | 'Connections') => void;
  active?: boolean;
}) {
  const preparedSummaryId = useId();
  const hasPreparedViews = !!publisherMetadata(snapshot).datasets.get(dataset.id)?.preparedViews
    ?.length;
  const reps = snapshot.catalog.representations.filter((r) => r.version === version?.id);
  const [representationId, setRepresentation] = useState(() =>
    defaultRepresentationId(snapshot, dataset, version, reps, initialRepresentationId),
  );
  const [received, setReceived] = useState<{ request: ReadRequest; result: ReadResult }>();
  const [readRequested, setReadRequested] = useState(false);
  const [identityAnnouncement, setIdentityAnnouncement] = useState('');
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [errorDiagnostic, setErrorDiagnostic] = useState('');
  const [loading, setLoading] = useState(false);
  const [cursor, setCursor] = useState<string>();
  const [history, setHistory] = useState<(string | undefined)[]>([]);
  const [retry, setRetry] = useState(0);
  const [filterField, setFilterField] = useState('');
  const [filterText, setFilterText] = useState('');
  const [filterKind, setFilterKind] = useState('string');
  const [filter, setFilter] = useState<ReadRequest['filter']>();
  const [selectedPreset, setActivePreset] = useState<ReadPreset>();
  const readPresets = useMemo(
    () => {
      const compositeColumns = new Set((snapshot.definitions?.[dataset.alias]?.properties ?? [])
        .filter((field) => isCompositeDeclaredField(field))
        .map((field) => field.name));
      return extractReadPresets(snapshot, dataset).filter((preset) =>
        (snapshot.capabilities.structuredRead === true || !(preset.columns || preset.filters || preset.sort)) &&
        ![...(preset.filters ?? []), ...(preset.sort ?? [])].some(({ column }) => compositeColumns.has(column)),
      );
    },
    [snapshot, dataset.id, dataset.alias],
  );
  const presetKey = (preset: ReadPreset | undefined) => preset?.scopedId ?? preset?.id;
  const activePreset = readPresets.find((preset) => presetKey(preset) === presetKey(selectedPreset));
  const [pageFilterField, setPageFilterField] = useState('');
  const [pageFilterText, setPageFilterText] = useState('');
  const [quickFacet, setQuickFacet] = useState<{ column: string; value: string }>();
  const [sqlFilter, setSqlFilter] = useState<{
    sql: string;
    loading: boolean;
    error: string;
    result?: QueryResult;
  }>();
  const [visibleColumns, setColumns] = useState<string[]>();
  const controller = useRef<AbortController>(null);
  const sqlController = useRef<AbortController>(null);

  useEffect(() => {
    if (!reps.some((r) => r.id === representationId)) {
      setRepresentation(
        defaultRepresentationId(snapshot, dataset, version, reps, initialRepresentationId),
      );
      setReadRequested(false);
      setCursor(undefined);
      setHistory([]);
      setReceived(undefined);
      setError('');
      setErrorCode('');
      setActivePreset(undefined);
      setPageFilterField('');
      setPageFilterText('');
      setQuickFacet(undefined);
      setSqlFilter(undefined);
    }
  }, [snapshot.id, dataset.id, version?.id, initialRepresentationId, representationId, reps.length]);

  const rep = reps.find((r) => r.id === representationId);
  const representationOptions = representationChoices(dataset, reps);
  const fields = snapshot.definitions[dataset.alias]?.properties ?? [];
  const readSupported =
    snapshot.capabilities.read &&
    (!snapshot.capabilities.readDatasetIds ||
      snapshot.capabilities.readDatasetIds.includes(dataset.id));
  const resourceAccess =
    version && rep ? resourceRecordAccess(snapshot, dataset, version, rep) : undefined;
  const currentRequest: ReadRequest | undefined =
    version && rep
      ? {
          catalogId: snapshot.id,
          catalogSha256: snapshot.identity.catalogSha256,
          datasetId: dataset.id,
          versionId: version.id,
          representationId: rep.id,
          releaseId: releaseId || releaseFor(snapshot, version.id)?.id,
          cursor,
          limit: activePreset?.limit ?? 10,
          ...(activePreset?.columns?.length ? { columns: activePreset.columns } : {}),
          ...(activePreset?.filters?.length ? { filters: activePreset.filters } : {}),
          ...(activePreset?.sort?.length ? { sort: activePreset.sort } : {}),
          filter,
        }
      : undefined;
  const result =
    received && currentRequest && sameReadRequest(received.request, currentRequest)
      ? received.result
      : undefined;
  const context =
    result && received
      ? {
          kind: 'page' as const,
          snapshot,
          dataset,
          request: received.request,
          result,
          visibleColumns,
        }
      : undefined;

  useEffect(() => {
    if (
      active &&
      readSupported &&
      rep &&
      resourceAccess === 'available' &&
      !readRequested &&
      !received &&
      !error &&
      !loading
    ) {
      setReadRequested(true);
    }
  }, [active, readSupported, rep?.id, resourceAccess, readRequested, received, error, loading]);

  useEffect(() => {
    if (!readRequested || !currentRequest || resourceAccess !== 'available') return;
    const abort = new AbortController();
    controller.current = abort;
    const body = currentRequest;
    setLoading(true);
    setError('');
    setErrorCode('');
    setReceived(undefined);
    request<ReadResult>('/api/read', abort.signal, body)
      .then((data) => {
        if (!abort.signal.aborted) {
          if (!readResultMatches(snapshot, body, data))
            throw new Error(
              'The response does not match this catalog, version and resource. Open the page again to retry.',
            );
          setReceived({ request: body, result: data });
          setQuickFacet(undefined);
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) {
          setError(e.message);
          setErrorCode(e.code || '');
          setErrorDiagnostic(e.technicalMessage || e.message);
        }
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [
    snapshot.identity.catalogSha256,
    dataset.id,
    version?.id,
    rep?.id,
    releaseId,
    cursor,
    filter,
    activePreset?.id,
    retry,
    readSupported,
    resourceAccess,
    readRequested,
  ]);

  useEffect(() => () => sqlController.current?.abort(), []);

  useEffect(() => {
    if (!active && loading) {
      controller.current?.abort();
      setLoading(false);
      setReadRequested(false);
      setError(
        'The viewer stopped waiting when you left this view. The native outcome may be unknown. Reload records to retry.',
      );
    }
  }, [active, loading]);

  const quickFacets = useMemo(() => {
    if (!result || result.status !== 'ok' || result.rows.length < 2) return [];
    const facets: { column: string; values: { value: string; count: number }[] }[] = [];
    for (const column of result.columns) {
      const counts = new Map<string, number>();
      let validRows = 0;
      let tooLong = false;
      for (const row of result.rows) {
        const val = scalarDisplayText(exactObjectField(row, column));
        if (!val) continue;
        if (val.length > 42) {
          tooLong = true;
          break;
        }
        validRows++;
        counts.set(val, (counts.get(val) ?? 0) + 1);
      }
      if (tooLong || validRows < 2) continue;
      if (counts.size >= 2 && counts.size <= 6 && counts.size < validRows) {
        facets.push({
          column,
          values: [...counts.entries()]
            .map(([value, count]) => ({ value, count }))
            .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)),
        });
      }
    }
    return facets.sort((a, b) => a.values.length - b.values.length).slice(0, 3);
  }, [result]);

  const filteredLoadedRows = useMemo(() => {
    if (!result || result.status !== 'ok') return { rows: [] as ExactObject[], positions: undefined as number[] | undefined };
    const needle = pageFilterText.trim().toLowerCase();
    if (!quickFacet && !needle) {
      return { rows: result.rows, positions: result.rowPositions };
    }
    const rows: ExactObject[] = [];
    const positions: number[] = [];
    result.rows.forEach((row, idx) => {
      if (quickFacet) {
        const val = scalarDisplayText(exactObjectField(row, quickFacet.column));
        if (val !== quickFacet.value) return;
      }
      if (needle) {
        const haystacks = pageFilterField
          ? [textValue(exactObjectField(row, pageFilterField)).toLowerCase()]
          : result.columns.map((col) => textValue(exactObjectField(row, col)).toLowerCase());
        if (!haystacks.some((h) => h.includes(needle))) return;
      }
      rows.push(row);
      positions.push(result.rowPositions?.[idx] ?? idx);
    });
    return { rows, positions: result.rowPositions ? positions : undefined };
  }, [result, quickFacet, pageFilterField, pageFilterText]);

  async function runFullTableSqlFilter() {
    if (!snapshot.capabilities.sql || !version || !rep) return;
    const clauses: string[] = [];
    if (quickFacet) {
      clauses.push(
        `CAST(${quotedSqlTable(quickFacet.column)} AS VARCHAR) = '${escapeSqlString(quickFacet.value)}'`,
      );
    }
    const needle = pageFilterText.trim();
    if (needle) {
      const escapedNeedle = escapeSqlString(needle.toLowerCase());
      if (pageFilterField) {
        clauses.push(
          `LOWER(CAST(${quotedSqlTable(pageFilterField)} AS VARCHAR)) LIKE '%${escapedNeedle}%'`,
        );
      } else {
        const searchableCols =
          result?.status === 'ok' && result.columns.length > 0
            ? result.columns
            : fields.filter((f) => !f.items && !f.properties).map((f) => f.name);
        if (searchableCols.length > 0) {
          clauses.push(
            `(${searchableCols
              .map(
                (col) =>
                  `LOWER(CAST(${quotedSqlTable(col)} AS VARCHAR)) LIKE '%${escapedNeedle}%'`,
              )
              .join(' OR ')})`,
          );
        }
      }
    }
    if (!clauses.length) return;
    const sql = `SELECT *\nFROM ${quotedSqlTable(dataset.alias)}\nWHERE ${clauses.join(' AND ')}\nLIMIT 25`;
    const sqlRequest: SqlRequest = {
      catalogId: snapshot.id,
      catalogSha256: snapshot.identity.catalogSha256,
      sql,
      bindings: {
        [dataset.alias]: {
          datasetId: dataset.id,
          versionId: version.id,
          representationId: rep.id,
          ...(releaseId || releaseFor(snapshot, version.id)?.id
            ? { releaseId: releaseId || releaseFor(snapshot, version.id)?.id }
            : {}),
        },
      },
      limit: 25,
    };
    sqlController.current?.abort();
    const abort = new AbortController();
    sqlController.current = abort;
    setSqlFilter({ sql, loading: true, error: '' });
    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sql));
      const sqlSha256 = [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
      const data = await request<QueryResult>('/api/sql', abort.signal, sqlRequest);
      if (abort.signal.aborted) return;
      if (!sqlResultMatches(snapshot, sqlRequest, data, sqlSha256)) {
        throw new Error('The SQL filter response did not match this dataset version and query.');
      }
      setSqlFilter({ sql, loading: false, error: '', result: data });
    } catch (e) {
      if (!abort.signal.aborted) {
        setSqlFilter({
          sql,
          loading: false,
          error: e instanceof Error ? e.message : 'Full-table SQL filter failed.',
        });
      }
    }
  }
  function applyFilter(e: React.SyntheticEvent<HTMLFormElement>) {
    e.preventDefault();
    setErrorCode('');
    try {
      setFilter(
        filterField
          ? { path: [{ field: filterField }], equals: jsonInput(filterText, filterKind) }
          : undefined,
      );
      setHistory([]);
      setCursor(undefined);
      setError('');
      setReadRequested(true);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function exportPage() {
    try {
      if (!result || !received)
        throw new Error('Open the selected record page again before downloading.');
      downloadJson(
        'ddk-record-page.json',
        pageExport(snapshot, received.request, result, visibleColumns),
      );
    } catch (e) {
      setError((e as Error).message);
      setErrorCode('export_too_large');
      setErrorDiagnostic((e as Error).message);
    }
  }
  const versions = snapshot.catalog.versions.filter(
    (item) => item.dataset === dataset.alias || item.dataset === dataset.id,
  );
  const cursorError = ['invalid_cursor', 'cursor_mismatch'].includes(errorCode);
  const quotaError = errorCode === 'native_quota';
  if (!version)
    return (
      <Section title="View records">
        <Notice
          title={
            versions.length
              ? 'Choose a data version to view records'
              : 'Records are not available in this portal'
          }
        >
          {versions.length
            ? 'Select a data version above to view its access details.'
            : 'You can explore the dataset description and fields. This catalog does not include a data version to open.'}
          {!versions.length && onShowMetadata && (
            <div>
              <p>Check the source references and related definitions supplied in this catalog.</p>
              <button onClick={() => onShowMetadata('Evidence')}>Checks & sources</button>{' '}
              <button onClick={() => onShowMetadata('Connections')}>Related data</button>
            </div>
          )}
        </Notice>
      </Section>
    );
  const hasClientFilter = Boolean(quickFacet || pageFilterText.trim());
  const canRunSqlFilter =
    snapshot.mode !== 'fixture' &&
    snapshot.capabilities.sql &&
    Boolean(quickFacet || pageFilterText.trim());

  return (
    <>
      <Section
        title="View records"
        aside={
          snapshot.mode === 'fixture' ? (
            <Badge status="unknown">Demonstration data</Badge>
          ) : snapshot.exampleData === 'authored' ? (
            <Badge status="unknown">Saved example data</Badge>
          ) : undefined
        }
      >
        {!readSupported ? (
          <Notice
            title={
              snapshot.capabilities.read
                ? 'Records for this dataset are not connected'
                : 'Viewing records is not connected'
            }
          >
            You can explore the dataset description and fields. This portal cannot open this
            dataset’s records.
            <Raw value={snapshot.capabilities} label="Reader connection details" />
          </Notice>
        ) : null}

        {reps.length > 1 && (
          <div className="data-toolbar">
            <label className="stack-label">
              File, table or service
              <select
                value={representationId}
                onChange={(e) => {
                  setReadRequested(false);
                  setRepresentation(e.target.value);
                  setCursor(undefined);
                  setHistory([]);
                  setReceived(undefined);
                  setPageFilterField('');
                  setPageFilterText('');
                  setQuickFacet(undefined);
                  setSqlFilter(undefined);
                }}
              >
                <option value="">Choose a file, table or service</option>
                {representationOptions.map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}

        <Cautions snapshot={snapshot} dataset={dataset} version={version} representation={rep} />

        {rep && resourceAccess !== 'available' && readSupported && (
          <Notice title="Records cannot be opened for this resource">
            {resourceAccess === 'unknown'
              ? 'Record availability is unknown. No read request has been made.'
              : resourceAccess === 'withheld'
                ? 'The publisher has withheld the exact reference needed to open these records.'
                : resourceAccess === 'not_records'
                  ? 'This resource supplies documentation, metadata or notifications rather than record access.'
                  : 'The catalog records this resource or version as unavailable.'}
          </Notice>
        )}

        {readSupported && rep && resourceAccess === 'available' && (
          <>
            {readPresets.length > 0 && (
              <div className="quick-facets" role="group" aria-label="Starter read presets">
                <span className="muted">Starter views:</span>
                {readPresets.map((preset) => {
                  const key = presetKey(preset)!;
                  const isSelected = presetKey(activePreset) === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      className="datamap-chip"
                      aria-pressed={isSelected}
                      title={preset.description}
                      onClick={() => {
                        sqlController.current?.abort();
                        setCursor(undefined);
                        setHistory([]);
                        setFilter(undefined);
                        setPageFilterField('');
                        setPageFilterText('');
                        setQuickFacet(undefined);
                        setSqlFilter(undefined);
                        setActivePreset(isSelected ? undefined : preset);
                        setReadRequested(true);
                      }}
                    >
                      {preset.title}
                    </button>
                  );
                })}
                {activePreset && (
                  <button
                    type="button"
                    onClick={() => {
                      sqlController.current?.abort();
                      setSqlFilter(undefined);
                      setCursor(undefined);
                      setHistory([]);
                      setActivePreset(undefined);
                      setReadRequested(true);
                    }}
                  >
                    Reset view
                  </button>
                )}
              </div>
            )}
            {snapshot.mode === 'fixture' ? (
              <form onSubmit={applyFilter} className="filter-form">
                <label>
                  Field
                  <select value={filterField} onChange={(e) => setFilterField(e.target.value)}>
                    <option value="">All records</option>
                    {fields
                      .filter((f) => !f.items && !f.properties)
                      .map((f) => (
                        <option value={f.name} key={f.name}>
                          {f.name}
                        </option>
                      ))}
                  </select>
                </label>
                <label>
                  Value type
                  <select
                    value={filterKind}
                    disabled={!filterField}
                    onChange={(e) => setFilterKind(e.target.value)}
                  >
                    {['string', 'integer', 'number', 'boolean', 'null'].map((t) => (
                      <option value={t} key={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Equals
                  <input
                    value={filterText}
                    disabled={!filterField || filterKind === 'null'}
                    onChange={(e) => setFilterText(e.target.value)}
                    placeholder="Exact value"
                  />
                </label>
                <button className="button secondary" type="submit">
                  Apply filter
                </button>
                {filter && (
                  <button
                    type="button"
                    onClick={() => {
                      setFilter(undefined);
                      setFilterField('');
                      setFilterText('');
                      setCursor(undefined);
                      setHistory([]);
                    }}
                  >
                    Clear filter
                  </button>
                )}
              </form>
            ) : (
              result?.status === 'ok' &&
              result.rows.length > 0 && (
                <div className="live-filter-wrap">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (canRunSqlFilter) void runFullTableSqlFilter();
                    }}
                    className="filter-form"
                  >
                    <label>
                      Filter loaded rows
                      <select
                        value={pageFilterField}
                        onChange={(e) => {
                          setPageFilterField(e.target.value);
                          setSqlFilter(undefined);
                        }}
                      >
                        <option value="">All columns on page</option>
                        {result.columns.map((col) => (
                          <option value={col} key={col}>
                            {col}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Contains
                      <input
                        type="search"
                        value={pageFilterText}
                        onChange={(e) => {
                          setPageFilterText(e.target.value);
                          setSqlFilter(undefined);
                        }}
                        placeholder="Filter loaded rows on this page…"
                      />
                    </label>
                    {hasClientFilter && (
                      <button
                        type="button"
                        onClick={() => {
                          setPageFilterField('');
                          setPageFilterText('');
                          setQuickFacet(undefined);
                          setSqlFilter(undefined);
                        }}
                      >
                        Clear filter
                      </button>
                    )}
                    {canRunSqlFilter && (
                      <button
                        type="button"
                        className="button secondary"
                        disabled={sqlFilter?.loading}
                        onClick={() => void runFullTableSqlFilter()}
                      >
                        {sqlFilter?.loading ? 'Running SQL filter…' : 'Run full-table SQL filter'}
                      </button>
                    )}
                  </form>

                  {quickFacets.length > 0 && (
                    <div
                      className="quick-facets"
                      role="group"
                      aria-label="Quick facets for loaded rows on this page"
                    >
                      <span className="muted">Quick facets (loaded page):</span>
                      {quickFacets.map((facet) => (
                        <span
                          key={facet.column}
                          className="quick-facet-group"
                          role="group"
                          aria-label={`Filter by ${facet.column}`}
                        >
                          <span className="muted">
                            <code>{facet.column}</code>:
                          </span>
                          {facet.values.map((entry) => {
                            const activeFacet =
                              quickFacet?.column === facet.column &&
                              quickFacet?.value === entry.value;
                            return (
                              <button
                                key={`${facet.column}:${entry.value}`}
                                type="button"
                                className="datamap-chip"
                                aria-pressed={activeFacet}
                                onClick={() => {
                                  setSqlFilter(undefined);
                                  setQuickFacet(
                                    activeFacet
                                      ? undefined
                                      : { column: facet.column, value: entry.value },
                                  );
                                }}
                              >
                                {entry.value} ({entry.count})
                              </button>
                            );
                          })}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )
            )}

            {sqlFilter?.error && (
              <Notice title="Full-table SQL filter could not run" kind="error">
                {sqlFilter.error}
              </Notice>
            )}

            {sqlFilter?.result && (
              <div className="sql-filter-results">
                <div className="result-bar">
                  <span role="status" aria-live="polite">
                    {sqlFilter.result.status === 'ok'
                      ? `Full-table SQL filter: ${sqlFilter.result.returned} matching ${sqlFilter.result.returned === 1 ? 'record' : 'records'} (limit 25)`
                      : `Full-table SQL filter: ${sqlFilter.result.reason ?? sqlFilter.result.status}`}
                  </span>
                  <button type="button" onClick={() => setSqlFilter(undefined)}>
                    ← Back to paginated records
                  </button>
                </div>
                <pre>{sqlFilter.sql}</pre>
                {sqlFilter.result.status === 'ok' &&
                  (sqlFilter.result.rows.length > 0 ? (
                    <ResultTable
                      rows={sqlFilter.result.rows}
                      columns={visibleColumns ?? sqlFilter.result.columns}
                      caption="Full-table SQL filter results"
                      renderRecord={(row) => (
                        <RecordPresentation
                          snapshot={snapshot}
                          binding={{
                            datasetId: dataset.id,
                            versionId: version.id,
                            representationId: rep.id,
                            ...(releaseId || releaseFor(snapshot, version.id)?.id
                              ? { releaseId: releaseId || releaseFor(snapshot, version.id)?.id }
                              : {}),
                          }}
                          row={row}
                          active={active}
                        />
                      )}
                    />
                  ) : (
                    <Notice title="No matching records">
                      The full-table SQL filter returned 0 matching records.
                    </Notice>
                  ))}
                {sqlFilter.result.execution?.kind === 'owner' &&
                  sqlFilter.result.execution.record && (
                    <EvidenceRecord
                      snapshot={snapshot}
                      record={sqlFilter.result.execution.record}
                      label="Inspect native SQL receipt"
                    />
                  )}
              </div>
            )}

            {!sqlFilter?.result && (
              <>
                <div className="result-bar">
                  <span role="status" aria-live="polite">
                    {loading
                      ? 'Loading records…'
                      : result?.status === 'ok'
                        ? hasClientFilter
                          ? `Showing ${filteredLoadedRows.rows.length} of ${result.returned} loaded ${result.returned === 1 ? 'record' : 'records'} on this page${result.total !== undefined ? ` · ${result.total} total` : ''}`
                          : `${result.returned} ${result.returned === 1 ? 'record' : 'records'} on this page${result.total !== undefined ? ` · ${result.total} matching ${result.total === 1 ? 'record' : 'records'}` : ''}`
                        : result || error
                          ? 'Records were not loaded.'
                          : 'Loading records…'}
                  </span>
                  <div>
                    {loading ? (
                      <button
                        onClick={() => {
                          controller.current?.abort();
                          setReadRequested(false);
                          setLoading(false);
                          setErrorCode('');
                          setError(
                            'Stopped waiting. The source may still finish the request; this portal does not know its outcome. Your version and filter are preserved.',
                          );
                        }}
                      >
                        Stop waiting
                      </button>
                    ) : !readRequested ? (
                      <button
                        type="button"
                        className="button primary"
                        onClick={() => {
                          setError('');
                          setReadRequested(true);
                        }}
                      >
                        Reload records
                      </button>
                    ) : null}
                    {result?.status === 'ok' && (
                      <>
                        {hasPreparedViews && result.rows.length > 0 && (
                          <button
                            onClick={() => document.getElementById(preparedSummaryId)?.focus()}
                          >
                            View page summary
                          </button>
                        )}
                        <button onClick={exportPage}>Download this page (JSON) ↓</button>
                      </>
                    )}
                  </div>
                </div>
                {error && (
                  <Notice
                    title={
                      cursorError
                        ? 'This page link is no longer valid'
                        : errorCode === 'export_too_large'
                          ? 'This page could not be downloaded'
                          : 'Records could not be loaded'
                    }
                    kind="error"
                    action={
                      cursorError ? (
                        <button
                          onClick={() => {
                            setHistory([]);
                            setCursor(undefined);
                            setRetry((v) => v + 1);
                          }}
                        >
                          Return to first page
                        </button>
                      ) : !quotaError &&
                        ![
                          'result_budget',
                          'column_budget',
                          'browser_budget',
                          'result_too_large',
                          'response_too_large',
                          'export_too_large',
                        ].includes(errorCode) &&
                        !error.startsWith('Stopped waiting') ? (
                        <button onClick={() => setRetry((v) => v + 1)}>Retry read</button>
                      ) : undefined
                    }
                  >
                    {cursorError ? 'Return to the first page to continue.' : error}
                    {snapshot.mode === 'fixture' &&
                      [
                        'result_budget',
                        'column_budget',
                        'browser_budget',
                        'export_too_large',
                      ].includes(errorCode) && (
                        <p>You can change the filter above and try again.</p>
                      )}
                    {errorCode && (
                      <Raw
                        value={{ code: errorCode, message: errorDiagnostic || error }}
                        label="Error details"
                      />
                    )}
                  </Notice>
                )}
                {result && result.status !== 'ok' && (
                  <Notice
                    title={
                      version.referenceDisclosure === 'withheld'
                        ? 'This version is withheld'
                        : result.status === 'unknown'
                          ? version.retention === 'unknown' || rep.availability === 'unknown'
                            ? 'Record availability is unknown'
                            : 'Request outcome is unknown'
                          : 'Records cannot be opened'
                    }
                  >
                    {version.referenceDisclosure === 'withheld'
                      ? 'The catalog does not disclose the details needed to open its records.'
                      : result.status === 'unknown'
                        ? version.retention === 'unknown' || rep.availability === 'unknown'
                          ? 'The catalog does not confirm whether this version can be opened.'
                          : 'This request did not establish an outcome. The source may still finish; this portal does not know its result.'
                        : result.reason}
                    {versions.length > 1 && <p>You can choose another listed version above.</p>}
                    <Raw
                      value={{ status: result.status, reason: result.reason }}
                      label="Access details"
                    />
                  </Notice>
                )}
                {result?.status === 'ok' &&
                  (result.rows.length ? (
                    <>
                      <details className="column-picker">
                        <summary>
                          Visible fields ({(visibleColumns ?? result.columns).length})
                        </summary>
                        <div>
                          {result.columns.map((c) => (
                            <label key={c}>
                              <input
                                type="checkbox"
                                checked={(visibleColumns ?? result.columns).includes(c)}
                                onChange={(e) =>
                                  setColumns(
                                    e.target.checked
                                      ? [...(visibleColumns ?? result.columns), c]
                                      : (visibleColumns ?? result.columns).filter((x) => x !== c),
                                  )
                                }
                              />
                              {c}
                            </label>
                          ))}
                        </div>
                      </details>

                      <BlankValuesHelp />
                      {filteredLoadedRows.rows.length > 0 ? (
                        <ResultTable
                          caption={context ? resultCaption(context) : undefined}
                          rows={filteredLoadedRows.rows}
                          columns={visibleColumns ?? result.columns}
                          positions={filteredLoadedRows.positions}
                          renderRecord={(row) => (
                            <>
                              {snapshot.capabilities.rowAction && active && (
                                <RelatedRecords start={{
                                  catalogId: snapshot.id, catalogSha256: snapshot.identity.catalogSha256,
                                  title: dataset.title ?? dataset.alias, binding: received!.request,
                                  records: [row], index: 0,
                                }} />
                              )}
                              <RecordPresentation
                                snapshot={snapshot}
                                binding={received!.request}
                                row={row}
                                active={active}
                              />
                            </>
                          )}
                        />
                      ) : (
                        <Notice title="No loaded records on this page match this filter">
                          Try clearing the page filter{canRunSqlFilter ? ' or run a full-table SQL filter above' : ''}.
                        </Notice>
                      )}
                      {received && (
                        <PreparedViews
                          id={preparedSummaryId}
                          snapshot={snapshot}
                          dataset={dataset}
                          request={received.request}
                          result={result}
                          onDownloadUnderlying={exportPage}
                        />
                      )}
                    </>
                  ) : (
                    <Notice
                      title={
                        filter ? 'No records match this filter' : 'This request returned no records'
                      }
                    >
                      {filter
                        ? 'Try another value or clear the filter. This result applies to the selected version.'
                        : 'This result applies to the selected version and request.'}
                    </Notice>
                  ))}
                {result?.continuation === 'unknown' && (
                  <Notice title="More records: unknown">
                    The source did not report whether more records are available. This page does not
                    establish the end of the dataset.
                  </Notice>
                )}
                <div className="pagination">
                  <span>
                    {result?.rowOrder === 'query-result'
                      ? `${result.continuation === 'complete' ? 'All records in this saved result returned' : 'This page only'} · query result order`
                      : snapshot.mode === 'fixture'
                        ? `${activePreset?.limit ?? 10} records per page · original order`
                        : `${activePreset?.limit ?? 10} records per page · source-reported positions`}
                  </span>
                  <div>
                    <button
                      disabled={!history.length || loading}
                      onClick={() => {
                        setCursor(history[history.length - 1]);
                        setHistory((h) => h.slice(0, -1));
                      }}
                    >
                      ← Previous
                    </button>
                    <button
                      disabled={!result?.nextCursor || loading}
                      onClick={() => {
                        setHistory((h) => [...h, cursor]);
                        setCursor(result!.nextCursor);
                      }}
                    >
                      Next →
                    </button>
                  </div>
                </div>
                {context && result?.status === 'ok' && <ResultContext {...context} />}
              </>
            )}
          </>
        )}
        {!reps.length && (
          <Notice title="No file, table or service is listed">
            The exact version exists in the catalog, but no file, table, or service is offered for
            it.
          </Notice>
        )}
      </Section>

      <Section title="Files, availability & resource details">
        <details className="raw">
          <summary>Files, tables, availability and update dates</summary>
          <ResourceDetails
            snapshot={snapshot}
            dataset={dataset}
            version={version}
            selectedRepresentationId={representationId}
            onSelectRepresentation={(id) => {
              setReadRequested(false);
              setRepresentation(id);
              setCursor(undefined);
              setHistory([]);
              setReceived(undefined);
              setPageFilterField('');
              setPageFilterText('');
              setQuickFacet(undefined);
              setSqlFilter(undefined);
            }}
          />
          {rep && (
            <details className="resource-dates">
              <summary>Dates and update expectations for this selection</summary>
              <DateContext
                snapshot={snapshot}
                dataset={dataset}
                version={version}
                representation={rep}
              />
            </details>
          )}
          <AvailabilityPanel snapshot={snapshot} versionId={version?.id} />
          {!!reps.length && (
            <details>
              <summary>File, table or service identifiers</summary>
              {representationOptions.some((choice) => / · Choice \d+$/.test(choice.label)) && (
                <p>
                  Choice numbers distinguish entries in this list; they do not indicate age or
                  priority.
                </p>
              )}
              {representationOptions.map((choice) => (
                <p key={choice.id}>
                  {choice.label}
                  <br />
                  <code>{choice.id}</code>{' '}
                  <button
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(choice.id);
                        setIdentityAnnouncement('File, table or service identifier copied.');
                      } catch {
                        setIdentityAnnouncement(
                          'Clipboard access is unavailable. Select and copy the identifier shown here.',
                        );
                      }
                    }}
                  >
                    Copy identifier
                  </button>
                </p>
              ))}
              <p role="status" aria-live="polite">
                {identityAnnouncement}
              </p>
            </details>
          )}
        </details>
      </Section>

      <Section title="Credit and terms for this selection">
        <AttributionContext
          snapshot={snapshot}
          dataset={dataset}
          version={version}
          representation={rep}
          releaseId={releaseId}
        />
      </Section>
      <Section title="Technical read details">
        {result?.attempt && (
          <EvidenceRecord
            snapshot={snapshot}
            record={result.attempt}
            label="Inspect viewer read request"
          />
        )}
        {result?.readEvidence && (
          <>
            {result.readEvidence.details !== undefined && (
              <Raw value={result.readEvidence.details} label="Read details" />
            )}
            <Raw value={result.readEvidence} label="Read evidence and consumed version" />
            {result.readEvidence.kind === 'owner' &&
              (result.readEvidence.record || result.readEvidence.details === undefined) && (
                <EvidenceRecord
                  snapshot={snapshot}
                  record={result.readEvidence.record}
                  label="Inspect native read receipt"
                />
              )}
          </>
        )}
        <Raw
          value={{ catalogSha256: snapshot.identity.catalogSha256, version, representation: rep }}
          label="Version, representation, and source identities"
        />
        <p className="muted">
          Numbers retain their exact text. Null, missing, empty text, and empty lists remain
          distinct. The viewer makes no source completeness or quality claim from readable records.
        </p>
      </Section>
    </>
  );
}
