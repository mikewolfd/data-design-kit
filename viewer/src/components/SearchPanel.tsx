import { resolveEffectiveSearchSources } from '../domain/search-source';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { CatalogDataset, CatalogSnapshot } from '../domain/types';
import { RequestError, request } from '../lib/client';
import { safeLink, titleOf, words } from '../lib/display';
import { Badge, Notice, Raw, Value } from './Primitives';

interface HighlightSpan {
  start: number;
  end: number;
}

interface SearchSnippet {
  field?: string;
  source_column?: string;
  text?: string;
  spans?: ([number, number] | HighlightSpan)[];
  highlights?: ([number, number] | HighlightSpan)[];
  page?: number;
  page_end?: number;
  page_offset_column?: string;
  url?: string;
  redacted?: boolean;
}

interface SearchResultItem {
  id?: string;
  collection?: string;
  source_id?: string;
  member_key?: string;
  title?: string;
  publication_date?: string;
  url?: string;
  source_url?: string;
  score?: number | string;
  rrf_score?: number | string;
  branch_rank?: number;
  citation_rank?: number;
  citation_tier?: string;
  snippet?: SearchSnippet;
  facets?: Record<string, string | string[]>;
  dates?: Record<string, string>;
  locator?: {
    catalogId: string;
    catalogTitle?: string;
    dataset: string;
    datasetId?: string;
    primaryKey?: Record<string, string | number>;
    versionId?: string | null;
  };
}

interface SearchResponse {
  status: string;
  mode?: string;
  configVersion?: string | null;
  configVersions?: Record<string, string>;
  hasMore?: boolean;
  results?: SearchResultItem[];
}

const ALL_CATALOGS_SCOPE = '__all_catalogs__';

interface SearchRecordResponse {
  status: string;
  id?: string;
  record?: Record<string, unknown>;
}

interface FacetsResponse {
  status: string;
  facetLabels?: Record<string, Record<string, string>>;
  facets?: Record<
    string,
    Array<{ value: string; label?: string; count: number }> | Record<string, number>
  >;
}

interface ScopedSearchMeta {
  catalogId: string;
  digest: string;
  sourceId: string;
  recencySources: string[];
  identifierSources?: string[];
  filterLabels: Record<string, string>;
}

function renderSafeSnippet(snippet?: SearchSnippet): ReactNode {
  if (!snippet) return null;
  if (snippet.redacted) {
    return <span className="muted">Snippet withheld under public disclosure policy.</span>;
  }
  // Normalize 1-for-1 PDF Symbol/Wingdings Private-Use-Area bullets to standard '•'
  // without altering UTF-16 length so highlight span offsets remain exact.
  const text = (snippet.text ?? '').replace(/[\uf0b7\uf0a7\uf0d8\uf076\uf0fc]/g, '•');
  if (!text) return null;
  const rawSpans = [
    ...(Array.isArray(snippet.spans) ? snippet.spans : []),
    ...(Array.isArray(snippet.highlights) ? snippet.highlights : []),
  ];
  const spans = rawSpans
    .map((s) =>
      Array.isArray(s)
        ? { start: Number(s[0]), end: Number(s[1]) }
        : { start: Number(s.start), end: Number(s.end) },
    )
    .filter(
      (s) =>
        Number.isInteger(s.start) &&
        Number.isInteger(s.end) &&
        s.start >= 0 &&
        s.end > s.start &&
        s.end <= text.length,
    )
    .sort((a, b) => a.start - b.start || b.end - a.end);

  if (!spans.length) return text;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  spans.forEach((span, idx) => {
    if (span.end <= cursor) return;
    if (span.start > cursor) nodes.push(text.slice(cursor, span.start));
    nodes.push(<mark key={idx}>{text.slice(Math.max(cursor, span.start), span.end)}</mark>);
    cursor = span.end;
  });
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

function pageCitationLabel(snippet?: SearchSnippet): string | undefined {
  if (!snippet || typeof snippet.page !== 'number' || !Number.isInteger(snippet.page) || snippet.page < 1) {
    return undefined;
  }
  if (
    typeof snippet.page_end === 'number' &&
    Number.isInteger(snippet.page_end) &&
    snippet.page_end > snippet.page
  ) {
    return `Pages ${snippet.page}–${snippet.page_end}`;
  }
  return `Page ${snippet.page}`;
}

function hitDateLabel(hit: SearchResultItem): string | undefined {
  if (typeof hit.publication_date === 'string' && hit.publication_date.trim()) {
    return hit.publication_date.trim();
  }
  if (hit.dates && typeof hit.dates === 'object') {
    for (const val of Object.values(hit.dates)) {
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
  }
  return undefined;
}

function renderRecordFieldValue(
  field: string,
  value: unknown,
  facetLabels?: Record<string, Record<string, string>>,
): ReactNode {
  if (Array.isArray(value)) {
    const scalars = value.filter(
      (item): item is string | number | boolean =>
        typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean',
    );
    if (scalars.length > 0 && scalars.length === value.length) {
      return (
        <span className="search-record-values">
          {scalars.map((item, idx) => {
            const raw = String(item);
            const label = facetLabels?.[field]?.[raw] ?? raw;
            return (
              <span key={`${raw}:${idx}`} className="search-pill">
                {label}
              </span>
            );
          })}
        </span>
      );
    }
  }
  return <Value value={value} />;
}

function compactScopeLabel(item: CatalogDataset): string {
  const title = titleOf(item).trim();
  if (title && title.length <= 56) return title;
  return words(item.alias);
}

export function SearchHitCard({
  hit,
  catalogId,
  datasetId,
  crossCatalog = false,
  facetLabels,
  onSelectDataset,
  onSelectCatalogDataset,
}: {
  hit: SearchResultItem;
  catalogId?: string;
  datasetId: string;
  crossCatalog?: boolean;
  facetLabels?: Record<string, Record<string, string>>;
  onSelectDataset?: (datasetId: string) => void;
  onSelectCatalogDataset?: (catalogId: string, datasetId: string) => void;
}) {
  const snippetUrl = !hit.snippet?.redacted ? safeLink(hit.snippet?.url ?? '') : undefined;
  const original = snippetUrl ?? safeLink(hit.source_url ?? '') ?? safeLink(hit.url ?? '');
  const snippetSource = hit.snippet?.source_column ?? hit.snippet?.field;
  const excerpt = !hit.snippet?.redacted && snippetSource === 'body' && hit.snippet?.text?.trim();
  const href = original && excerpt && !original.includes('#')
    ? `${original}#:~:text=${encodeURIComponent(excerpt).replaceAll('-', '%2D')}`
    : original;
  const score = typeof hit.score === 'string' && hit.score.trim() ? Number(hit.score) : hit.score;
  const rrfScore =
    typeof hit.rrf_score === 'string' && hit.rrf_score.trim()
      ? Number(hit.rrf_score)
      : hit.rrf_score;
  const hasRrfScore = typeof rrfScore === 'number' && Number.isFinite(rrfScore);
  const pageLabel = pageCitationLabel(hit.snippet);
  const dateLabel = hitDateLabel(hit);
  const primaryKeyEntries = hit.locator?.primaryKey ? Object.entries(hit.locator.primaryKey) : [];
  const inspectCatalogId = hit.locator?.catalogId ?? catalogId;
  const isForeignCatalog = Boolean(
    hit.locator?.catalogId && catalogId && hit.locator.catalogId !== catalogId,
  );
  const showCatalogPill = Boolean(
    hit.locator?.catalogId && (crossCatalog || isForeignCatalog || hasRrfScore),
  );
  const [inspectOpen, setInspectOpen] = useState(false);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [recordFields, setRecordFields] = useState<Record<string, unknown> | null>(null);
  const inspectAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    inspectAbortRef.current?.abort();
    inspectAbortRef.current = null;
    setInspectOpen(false);
    setInspectLoading(false);
    setInspectError(null);
    setRecordFields(null);
    return () => {
      inspectAbortRef.current?.abort();
    };
  }, [inspectCatalogId, hit.id]);

  async function toggleInspectRecord() {
    if (inspectOpen) {
      setInspectOpen(false);
      return;
    }
    setInspectOpen(true);
    if (recordFields || !inspectCatalogId || !hit.id) return;
    inspectAbortRef.current?.abort();
    const abort = new AbortController();
    inspectAbortRef.current = abort;
    setInspectLoading(true);
    setInspectError(null);
    try {
      const response = await request<SearchRecordResponse>('/api/search', abort.signal, {
        catalogId: inspectCatalogId,
        recordId: hit.id,
      });
      if (abort.signal.aborted) return;
      if (response.record && typeof response.record === 'object') {
        setRecordFields(response.record);
      } else {
        setInspectError('No additional disclosed fields were returned for this record.');
      }
    } catch (err: any) {
      if (abort.signal.aborted) return;
      setInspectError(err instanceof RequestError ? err.message : String(err?.message ?? err));
    } finally {
      if (!abort.signal.aborted) setInspectLoading(false);
    }
  }

  const recordEntries = recordFields
    ? Object.entries(recordFields).filter(([, val]) => val !== null && val !== undefined && val !== '')
    : [];

  return (
    <article className="search-hit-card">
      <div className="search-hit-head">
        <div className="search-hit-title-group">
          <strong className="search-hit-title">
            {hit.title || hit.member_key || hit.id || 'Matched record'}
          </strong>
          <div className="search-hit-badges">
            {showCatalogPill && (
              <span className="search-pill search-pill-accent">
                Catalog: {hit.locator!.catalogTitle ?? hit.locator!.catalogId}
              </span>
            )}
            {pageLabel && <span className="search-pill search-pill-accent">{pageLabel}</span>}
            {dateLabel && <span className="search-pill">{dateLabel}</span>}
            {hit.citation_tier && (
              <span className="search-pill">{words(hit.citation_tier)}</span>
            )}
            {hit.snippet?.source_column && (
              <span className="search-pill muted">Field: {hit.snippet.source_column}</span>
            )}
          </div>
        </div>
        {hasRrfScore ? (
          <span
            className="search-score-chip"
            title="Reciprocal Rank Fusion score across collections"
          >
            RRF {rrfScore.toFixed(4)}
          </span>
        ) : (
          typeof score === 'number' &&
          Number.isFinite(score) && (
            <span className="search-score-chip" title="BM25 lexical relevance score">
              BM25 {score.toFixed(2)}
            </span>
          )
        )}
      </div>
      {hit.snippet && <p className="search-hit-snippet">{renderSafeSnippet(hit.snippet)}</p>}
      <div className="search-hit-footer">
        <div className="search-hit-locator">
          {hit.locator && (
            <>
              <span className="search-pill">
                Dataset: <code>{hit.locator.dataset}</code>
              </span>
              {primaryKeyEntries.map(([key, value]) => (
                <span key={key} className="search-pill">
                  {key}: <code>{String(value)}</code>
                </span>
              ))}
            </>
          )}
        </div>
        <div className="search-hit-actions">
          {href && (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="button secondary"
            >
              Open original
            </a>
          )}
          {inspectCatalogId && hit.id && (
            <button
              type="button"
              className="button secondary"
              aria-expanded={inspectOpen}
              onClick={() => void toggleInspectRecord()}
            >
              {inspectOpen ? 'Hide details' : 'Inspect record'}
            </button>
          )}
          {hit.locator &&
            (isForeignCatalog
              ? onSelectCatalogDataset && (
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() =>
                      onSelectCatalogDataset(
                        hit.locator!.catalogId,
                        hit.locator!.datasetId ?? hit.locator!.dataset,
                      )
                    }
                  >
                    Open dataset
                  </button>
                )
              : onSelectDataset &&
                (hit.locator.datasetId || hit.locator.dataset) !== datasetId && (
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() =>
                      onSelectDataset(hit.locator!.datasetId ?? hit.locator!.dataset)
                    }
                  >
                    Open dataset
                  </button>
                ))}
        </div>
      </div>
      {inspectOpen && (
        <div className="search-record-drawer" role="region" aria-label="Matched record details">
          {inspectLoading && (
            <p className="muted" role="status" style={{ margin: 0 }}>
              Loading disclosed record details…
            </p>
          )}
          {inspectError && (
            <p className="muted" role="alert" style={{ margin: 0 }}>
              {inspectError}
            </p>
          )}
          {!inspectLoading && !inspectError && recordEntries.length > 0 && (
            <dl className="search-record-facts">
              {recordEntries.map(([field, value]) => (
                <div key={field} className="search-record-fact">
                  <dt>{words(field)}</dt>
                  <dd>{renderRecordFieldValue(field, value, facetLabels)}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      )}
    </article>
  );
}

function normalizeFacetBuckets(
  raw:
    | Array<{ value: string; label?: string; count: number }>
    | Record<string, number>
    | undefined,
): Array<{ value: string; label?: string; count: number }> {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .filter((entry) => entry && typeof entry.value === 'string')
      .map((entry) => ({
        value: entry.value,
        ...(typeof entry.label === 'string' && entry.label ? { label: entry.label } : {}),
        count: Number(entry.count ?? 0),
      }));
  }
  return Object.entries(raw).map(([value, count]) => ({ value, count: Number(count ?? 0) }));
}

function mappedSources(snapshot: CatalogSnapshot) {
  const { targets } = resolveEffectiveSearchSources(snapshot, snapshot.audience);
  return [...targets].flatMap(([sourceId, target]) => {
    const dataset = snapshot.catalog.datasets.find((item) => item.alias === target.dataset);
    const collection = target.searchCollection ?? snapshot.searchCollection ?? '';
    return dataset ? [[sourceId, dataset, collection] as const] : [];
  });
}

export function SearchPanel({
  snapshot,
  dataset,
  searchableCatalogs,
  onSelectDataset,
  onSelectCatalogDataset,
  onOpenData,
}: {
  snapshot: CatalogSnapshot;
  dataset: CatalogDataset;
  searchableCatalogs?: ReadonlyArray<{ id: string; title: string }>;
  onSelectDataset?: (datasetId: string) => void;
  onSelectCatalogDataset?: (catalogId: string, datasetId: string) => void;
  onOpenData?: () => void;
}) {
  const searchAbortRef = useRef<AbortController | null>(null);
  const [query, setQuery] = useState('');
  const [mustInput, setMustInput] = useState('');
  const [identifier, setIdentifier] = useState('');
  const sources = mappedSources(snapshot);
  const canSearchAllCatalogs = Boolean(searchableCatalogs && searchableCatalogs.length > 1);
  const defaultScope =
    sources.find(([, item]) => item.id === dataset.id)?.[0] ?? sources[0]?.[0] ?? '';
  const [scope, setScope] = useState(defaultScope);
  const isAllCatalogs = canSearchAllCatalogs && scope === ALL_CATALOGS_SCOPE;
  const sourceId = isAllCatalogs ? '' : sources.some(([id]) => id === scope) ? scope : defaultScope;
  const selectedScopeValue = isAllCatalogs ? ALL_CATALOGS_SCOPE : sourceId;
  const hasDistinctCollections = new Set(sources.map(([, , col]) => col)).size > 1;
  const metaSourceId = hasDistinctCollections && !isAllCatalogs && sourceId ? sourceId : '';
  const [matching, setMatching] = useState<'auto' | 'all' | 'any'>('auto');
  const [sort, setSort] = useState('relevance');
  const [meta, setMeta] = useState<ScopedSearchMeta>();
  const digest = snapshot.identity.catalogSha256;
  const metaMatches =
    meta?.catalogId === snapshot.id &&
    meta.digest === digest &&
    meta.sourceId === metaSourceId;
  const canSortByRecency = Boolean(
    !isAllCatalogs && metaMatches && meta!.recencySources.includes(sourceId),
  );
  const showIdentifierInput =
    isAllCatalogs ||
    !metaMatches ||
    meta!.identifierSources === undefined ||
    (sourceId ? meta!.identifierSources.includes(sourceId) : meta!.identifierSources.length > 0);
  const effectiveSort = canSortByRecency ? sort : 'relevance';
  const [page, setPage] = useState(1);
  const [selectedFilters, setSelectedFilters] = useState<Record<string, string[]>>({});
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [facets, setFacets] = useState<
    Record<string, Array<{ value: string; label?: string; count: number }>>
  >({});
  const [facetLabels, setFacetLabels] = useState<Record<string, Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);

  useEffect(() => {
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    setScope(defaultScope);
    setSelectedFilters({});
    setResult(null);
    setFacets({});
    setFacetLabels({});
    setPage(1);
    setError(null);
    setBusy(false);
    return () => {
      searchAbortRef.current?.abort();
    };
  }, [snapshot.id, snapshot.identity.catalogSha256, dataset.id, defaultScope]);

  useEffect(() => {
    if (!showIdentifierInput && identifier) {
      setIdentifier('');
    }
  }, [showIdentifierInput, identifier]);

  useEffect(() => {
    if (isAllCatalogs) {
      setMeta(undefined);
      return;
    }
    const abort = new AbortController();
    setMeta(undefined);
    const params = new URLSearchParams({ catalogId: snapshot.id, catalogs: '1' });
    if (metaSourceId) params.set('sourceId', metaSourceId);
    void request<{
      recencySources?: string[];
      identifierSources?: string[];
      filterFields?: Array<{ name: string; label?: string }>;
    }>(`/api/search?${params}`, abort.signal)
      .then((res) => {
        if (abort.signal.aborted) return;
        const filterLabels: Record<string, string> = {};
        for (const field of res.filterFields ?? []) {
          if (field && typeof field.name === 'string' && typeof field.label === 'string' && field.label.trim()) {
            filterLabels[field.name] = field.label.trim();
          }
        }
        setMeta({
          catalogId: snapshot.id,
          digest,
          sourceId: metaSourceId,
          recencySources: res.recencySources ?? [],
          identifierSources: res.identifierSources,
          filterLabels,
        });
      })
      .catch(() => {});
    return () => abort.abort();
  }, [snapshot.id, digest, metaSourceId, isAllCatalogs]);

  async function executeSearch(nextPage = 1, nextFilters = selectedFilters) {
    searchAbortRef.current?.abort();
    const abort = new AbortController();
    searchAbortRef.current = abort;
    setBusy(true);
    setError(null);
    const must = mustInput
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const payload = isAllCatalogs
      ? {
          catalogIds: 'all' as const,
          query,
          identifier: showIdentifierInput ? identifier.trim() || null : null,
          must,
          ...(matching !== 'auto' ? { matching } : {}),
          sort: effectiveSort,
          page: nextPage,
          limit: 25,
          filters: nextFilters,
        }
      : {
          catalogId: snapshot.id,
          ...(!sourceId && snapshot.audience === 'local' ? { dataset: dataset.alias } : {}),
          query,
          identifier: showIdentifierInput ? identifier.trim() || null : null,
          must,
          ...(matching !== 'auto' ? { matching } : {}),
          sort: effectiveSort,
          page: nextPage,
          limit: 25,
          filters: sourceId ? { ...nextFilters, source_id: [sourceId] } : nextFilters,
        };
    try {
      const [searchRes, facetRes] = isAllCatalogs
        ? [await request<SearchResponse>('/api/search', abort.signal, payload), null]
        : await Promise.all([
            request<SearchResponse>('/api/search', abort.signal, payload),
            request<FacetsResponse>('/api/facets', abort.signal, payload).catch(() => null),
          ]);
      if (abort.signal.aborted) return;
      setResult(searchRes);
      setPage(nextPage);
      if (facetRes?.facets && typeof facetRes.facets === 'object') {
        const mapped: Record<string, Array<{ value: string; label?: string; count: number }>> = {};
        for (const [key, val] of Object.entries(facetRes.facets)) {
          const buckets = normalizeFacetBuckets(val);
          if (buckets.length > 0) mapped[key] = buckets;
        }
        setFacets(mapped);
        setFacetLabels(facetRes.facetLabels ?? {});
      } else {
        setFacets({});
        setFacetLabels({});
      }
    } catch (err: any) {
      if (abort.signal.aborted) return;
      if (err instanceof RequestError) {
        setError({ code: err.code, message: err.message });
      } else {
        setError({ code: 'search_error', message: String(err?.message ?? err) });
      }
    } finally {
      if (!abort.signal.aborted) {
        setBusy(false);
      }
    }
  }

  function toggleFacet(field: string, value: string) {
    const existing = selectedFilters[field] ?? [];
    const updated = existing.includes(value)
      ? existing.filter((v) => v !== value)
      : [...existing, value];
    const nextFilters = { ...selectedFilters };
    if (updated.length > 0) nextFilters[field] = updated;
    else delete nextFilters[field];
    setSelectedFilters(nextFilters);
    void executeSearch(1, nextFilters);
  }

  const activeFilterCount = Object.values(selectedFilters).reduce((sum, list) => sum + list.length, 0);

  return (
    <section
      id="panel-Search"
      role="tabpanel"
      aria-labelledby="tab-Search"
      className="panel-section"
    >
      <div className="panel-header">
        <div>
          <h2>Full-text search</h2>
          <p className="muted">
            Search document text and exact phrases across indexed datasets, with verified page
            provenance and inline record inspection.
          </p>
        </div>
        {result?.configVersion && (
          <Badge status="passed">Index {result.configVersion.slice(0, 10)}</Badge>
        )}
      </div>

      <form
        className="query-controls"
        onSubmit={(event) => {
          event.preventDefault();
          void executeSearch(1);
        }}
      >
        <div className="search-form-grid">
          <label className="search-field-wide">
            Search terms
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Keywords or topics…"
            />
          </label>
          <label>
            Required phrases (comma-separated)
            <input
              type="text"
              value={mustInput}
              onChange={(e) => setMustInput(e.target.value)}
              placeholder="e.g. East Palestine, oversight"
            />
          </label>
          {showIdentifierInput && (
            <label>
              Exact identifier
              <input
                type="text"
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                placeholder="e.g. 119-hr-1 or docket ID"
              />
            </label>
          )}
          {(sources.length > 0 || canSearchAllCatalogs) && (
            <label>
              Scope
              <select
                value={selectedScopeValue}
                onChange={(e) => {
                  searchAbortRef.current?.abort();
                  setScope(e.target.value);
                  setSort('relevance');
                  setSelectedFilters({});
                  setResult(null);
                  setFacets({});
                  setFacetLabels({});
                  setPage(1);
                  setError(null);
                  setBusy(false);
                }}
              >
                {sources.map(([id, item]) => (
                  <option key={id} value={id}>
                    {compactScopeLabel(item)}
                    {sources.filter(([, candidate]) => candidate.id === item.id).length > 1
                      ? ` (${id})`
                      : ''}
                  </option>
                ))}
                {canSearchAllCatalogs && (
                  <optgroup label="Cross-catalog">
                    <option value={ALL_CATALOGS_SCOPE}>All indexed catalogs (RRF)</option>
                  </optgroup>
                )}
              </select>
            </label>
          )}
          <label>
            Term matching
            <select
              value={matching}
              onChange={(e) => setMatching(e.target.value as 'auto' | 'all' | 'any')}
            >
              <option value="auto">Auto (smart query)</option>
              <option value="all">Match all terms</option>
              <option value="any">Match any term</option>
            </select>
          </label>
          <label>
            Sort order
            <select value={effectiveSort} onChange={(e) => setSort(e.target.value)}>
              <option value="relevance">
                {isAllCatalogs ? 'Relevance (RRF)' : 'Relevance (BM25)'}
              </option>
              {canSortByRecency && <option value="recency">Newest first</option>}
            </select>
          </label>
        </div>

        <div className="search-form-actions">
          <button type="submit" className="button primary" disabled={busy}>
            {busy ? 'Searching…' : 'Search records'}
          </button>
          {activeFilterCount > 0 && (
            <button
              type="button"
              className="button secondary"
              onClick={() => {
                setSelectedFilters({});
                void executeSearch(1, {});
              }}
            >
              Clear facet filters ({activeFilterCount})
            </button>
          )}
        </div>
      </form>

      {error && (
        <Notice
          title={
            error.code === 'search_unavailable'
              ? 'Full-text search is temporarily unavailable'
              : error.code === 'search_not_indexed'
                ? 'This collection uses structured dataset reads'
                : 'Search request could not be completed'
          }
          kind={
            error.code === 'search_unavailable' || error.code === 'search_not_indexed'
              ? 'warn'
              : 'error'
          }
        >
          <p style={{ margin: '0 0 0.5rem' }}>{error.message}</p>
          {error.code === 'search_not_indexed' && onOpenData && (
            <button type="button" className="button secondary" onClick={onOpenData}>
              Browse dataset records →
            </button>
          )}
        </Notice>
      )}

      {isAllCatalogs && (
        <p className="muted" style={{ marginTop: '0.5rem', marginBottom: 0 }}>
          Facets are available when searching a single catalog.
        </p>
      )}

      {Object.keys(facets).length > 0 && (
        <div className="search-facets" aria-label="Search result filters">
          {Object.entries(facets).map(([field, buckets]) => (
            <div key={field} className="search-facet-group">
              <strong className="search-facet-heading">
                {meta?.filterLabels[field] || words(field)}
              </strong>
              <div className="search-facet-pills">
                {buckets.slice(0, 8).map((bucket) => {
                  const active = (selectedFilters[field] ?? []).includes(bucket.value);
                  return (
                    <button
                      key={bucket.value}
                      type="button"
                      className={active ? 'button primary' : 'button secondary'}
                      aria-pressed={active}
                      onClick={() => toggleFacet(field, bucket.value)}
                    >
                      {bucket.label || facetLabels[field]?.[bucket.value] || bucket.value} (
                      {bucket.count})
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {result && (
        <div style={{ marginTop: '1rem' }}>
          <p className="muted" role="status">
            Showing {(result.results ?? []).length} result
            {(result.results ?? []).length === 1 ? '' : 's'} on page {page}.
          </p>
          {(result.results ?? []).length === 0 ? (
            <div className="search-empty-state">
              <p style={{ margin: 0 }}>
                No matching records were found for this query. Try broadening your terms, switching
                to <strong>Match any term</strong>, or clearing facet filters.
              </p>
            </div>
          ) : (
            <div className="search-results-list">
              {(result.results ?? []).map((hit, idx) => (
                <SearchHitCard
                  key={`${hit.collection ?? hit.locator?.catalogId ?? ''}:${hit.id ?? `${hit.source_id}:${hit.member_key}:${idx}`}`}
                  hit={hit}
                  catalogId={snapshot.id}
                  datasetId={dataset.id}
                  crossCatalog={isAllCatalogs || result.mode === 'cross_catalog'}
                  facetLabels={facetLabels}
                  onSelectDataset={onSelectDataset}
                  onSelectCatalogDataset={onSelectCatalogDataset}
                />
              ))}
            </div>
          )}
          <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.85rem' }}>
            {page > 1 && (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => void executeSearch(page - 1)}
              >
                Previous page
              </button>
            )}
            {result.hasMore && (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => void executeSearch(page + 1)}
              >
                Next page
              </button>
            )}
          </div>
          <details style={{ marginTop: '0.85rem' }}>
            <summary>Technical search response</summary>
            <Raw label="Search response" value={result} />
          </details>
        </div>
      )}
    </section>
  );
}
