import { resolveEffectiveSearchSources } from '../domain/search-source';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { CatalogDataset, CatalogSnapshot } from '../domain/types';
import { RequestError, request } from '../lib/client';
import { titleOf } from '../lib/display';
import { Badge, Notice, Raw } from './Primitives';

interface HighlightSpan {
  start: number;
  end: number;
}

interface SearchSnippet {
  field?: string;
  text?: string;
  spans?: ([number, number] | HighlightSpan)[];
  highlights?: ([number, number] | HighlightSpan)[];
  redacted?: boolean;
}

interface SearchResultItem {
  id?: string;
  source_id?: string;
  member_key?: string;
  title?: string;
  url?: string;
  score?: number | string;
  snippet?: SearchSnippet;
  facets?: Record<string, string | string[]>;
  dates?: Record<string, string>;
  locator?: {
    catalogId: string;
    dataset: string;
    datasetId?: string;
    primaryKey?: Record<string, string | number>;
    versionId?: string | null;
  };
}

interface SearchResponse {
  status: string;
  configVersion?: string | null;
  hasMore?: boolean;
  results?: SearchResultItem[];
}

interface FacetsResponse {
  status: string;
  facetLabels?: Record<string, Record<string, string>>;
  facets?: Record<
    string,
    Array<{ value: string; label?: string; count: number }> | Record<string, number>
  >;
}

function renderSafeSnippet(snippet?: SearchSnippet): ReactNode {
  if (!snippet) return null;
  if (snippet.redacted) {
    return <span className="muted">Snippet withheld under public disclosure policy.</span>;
  }
  const text = snippet.text ?? '';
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

export function SearchHitCard({
  hit,
  datasetId,
  onSelectDataset,
}: {
  hit: SearchResultItem;
  datasetId: string;
  onSelectDataset?: (datasetId: string) => void;
}) {
  const score = typeof hit.score === 'string' && hit.score.trim() ? Number(hit.score) : hit.score;
  return (
    <article
      style={{
        border: '1px solid var(--line, #d7dce4)',
        borderRadius: '8px',
        padding: '0.85rem 1rem',
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: '0.75rem',
          alignItems: 'baseline',
        }}
      >
        <strong>{hit.title || hit.member_key || hit.id || 'Matched record'}</strong>
        {typeof score === 'number' && Number.isFinite(score) && (
          <span className="muted" style={{ fontSize: '0.8rem' }}>
            BM25 {score.toFixed(2)}
          </span>
        )}
      </div>
      {hit.snippet && (
        <p style={{ margin: '0.45rem 0' }}>{renderSafeSnippet(hit.snippet)}</p>
      )}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '0.5rem',
          alignItems: 'center',
          fontSize: '0.82rem',
        }}
      >
        {hit.locator && (
          <>
            <code>{hit.locator.dataset}</code>
            {hit.locator.primaryKey && <code>{JSON.stringify(hit.locator.primaryKey)}</code>}
            {onSelectDataset &&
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
              )}
          </>
        )}
      </div>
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
    return dataset ? [[sourceId, dataset] as const] : [];
  });
}

export function SearchPanel({
  snapshot,
  dataset,
  onSelectDataset,
}: {
  snapshot: CatalogSnapshot;
  dataset: CatalogDataset;
  onSelectDataset?: (datasetId: string) => void;
}) {
  const searchAbortRef = useRef<AbortController | null>(null);
  const [query, setQuery] = useState('');
  const [mustInput, setMustInput] = useState('');
  const [identifier, setIdentifier] = useState('');
  const sources = mappedSources(snapshot);
  const defaultScope = sources.find(([, item]) => item.id === dataset.id)?.[0] ?? sources[0]?.[0] ?? '';
  const [scope, setScope] = useState(defaultScope);
  const sourceId = sources.some(([id]) => id === scope) ? scope : defaultScope;
  const [matching, setMatching] = useState<'all' | 'any'>('all');
  const [sort, setSort] = useState('relevance');
  const [recency, setRecency] = useState<{ catalogId: string; digest: string; sources: string[] }>();
  const digest = snapshot.identity.catalogSha256;
  const canSortByRecency = recency?.catalogId === snapshot.id && recency.digest === digest && recency.sources.includes(sourceId);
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
    const abort = new AbortController();
    setRecency(undefined);
    const params = new URLSearchParams({ catalogId: snapshot.id, catalogs: '1' });
    void request<{ recencySources?: string[] }>(`/api/search?${params}`, abort.signal)
      .then((meta) => {
        if (!abort.signal.aborted) setRecency({ catalogId: snapshot.id, digest, sources: meta.recencySources ?? [] });
      })
      .catch(() => {});
    return () => abort.abort();
  }, [snapshot.id, digest]);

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
    const payload = {
      catalogId: snapshot.id,
      ...(!sourceId && snapshot.audience === 'local' ? { dataset: dataset.alias } : {}),
      query,
      identifier: identifier.trim() || null,
      must,
      matching,
      sort: effectiveSort,
      page: nextPage,
      limit: 25,
      filters: sourceId ? { ...nextFilters, source_id: [sourceId] } : nextFilters,
    };
    try {
      const [searchRes, facetRes] = await Promise.all([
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

  return (
    <section
      id="panel-Search"
      role="tabpanel"
      aria-labelledby="tab-Search"
      className="panel-section"
    >
      <div className="panel-header">
        <div>
          <h2>Full-text search (SereneDB)</h2>
          <p className="muted">
            BM25, exact-phrase, and identifier retrieval powered by SereneDB, scoped to disclosed
            catalog datasets and compound primary keys.
          </p>
        </div>
        {result?.configVersion && <Badge status="passed">Index {result.configVersion.slice(0, 10)}</Badge>}
      </div>

      <form
        className="query-controls"
        onSubmit={(event) => {
          event.preventDefault();
          void executeSearch(1);
        }}
      >
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
            gap: '0.75rem',
            marginBottom: '0.75rem',
          }}
        >
          <label>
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
              placeholder="e.g. clean water, oversight"
            />
          </label>
          <label>
            Exact identifier
            <input
              type="text"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder="e.g. 119-hr-1 or docket ID"
            />
          </label>
          {sources.length > 0 && (
            <label>
              Scope
              <select value={sourceId} onChange={(e) => {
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
              }}>
                {sources.map(([id, item]) => (
                  <option key={id} value={id}>
                    {titleOf(item)}{sources.filter(([, candidate]) => candidate.id === item.id).length > 1 ? ` (${id})` : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            Term matching
            <select
              value={matching}
              onChange={(e) => setMatching(e.target.value as 'all' | 'any')}
            >
              <option value="all">Match all terms</option>
              <option value="any">Match any term</option>
            </select>
          </label>
          <label>
            Sort order
            <select value={effectiveSort} onChange={(e) => setSort(e.target.value)}>
              <option value="relevance">BM25 relevance</option>
              {canSortByRecency && <option value="recency">Newest first</option>}
            </select>
          </label>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
          <button type="submit" className="button" disabled={busy}>
            {busy ? 'Searching SereneDB…' : 'Search records'}
          </button>
          {Object.keys(selectedFilters).length > 0 && (
            <button
              type="button"
              className="button secondary"
              onClick={() => {
                setSelectedFilters({});
                void executeSearch(1, {});
              }}
            >
              Clear facet filters
            </button>
          )}
        </div>
      </form>

      {error && (
        <Notice
          title={
            error.code === 'search_unavailable'
              ? 'Full-text search engine unavailable'
              : 'Search request could not be completed'
          }
          kind={error.code === 'search_unavailable' ? 'warn' : 'error'}
        >
          {error.message}
        </Notice>
      )}

      {Object.keys(facets).length > 0 && (
        <div style={{ marginTop: '1rem', display: 'flex', flexWrap: 'wrap', gap: '1rem' }}>
          {Object.entries(facets).map(([field, buckets]) => (
            <div key={field} style={{ minWidth: '180px' }}>
              <strong style={{ display: 'block', fontSize: '0.82rem', marginBottom: '0.35rem' }}>
                {field}
              </strong>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
                {buckets.slice(0, 8).map((bucket) => {
                  const active = (selectedFilters[field] ?? []).includes(bucket.value);
                  return (
                    <button
                      key={bucket.value}
                      type="button"
                      className={active ? 'button' : 'button secondary'}
                      onClick={() => toggleFacet(field, bucket.value)}
                    >
                      {bucket.label || facetLabels[field]?.[bucket.value] || bucket.value} ({bucket.count})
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
          <div style={{ display: 'grid', gap: '0.75rem' }}>
            {(result.results ?? []).map((hit, idx) => (
              <SearchHitCard
                key={hit.id ?? `${hit.source_id}:${hit.member_key}:${idx}`}
                hit={hit}
                datasetId={dataset.id}
                onSelectDataset={onSelectDataset}
              />
            ))}
          </div>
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
            <summary>Raw SereneDB search response</summary>
            <Raw label="SereneDB response" value={result} />
          </details>
        </div>
      )}
    </section>
  );
}
