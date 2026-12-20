import { federationForList } from '../../deployments/spicygov';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CatalogSummary } from '../domain/types';
import { request } from '../lib/client';
import { safeLink } from '../lib/display';
import { enumLabel } from '../lib/content';
import {
  filterCrossStackOntology,
  type CrossStackConceptOccurrence,
  type CrossStackOntology,
  type ViewerLinkEndpoint,
} from '../lib/ontology';
import { Badge, Notice, Section } from './Primitives';
import { LayerPill } from './datamap/LayerPill';

type OntologyApiResponse = CrossStackOntology & {
  status: string;
  unavailable?: { id: string; reason: string }[];
};

export function OntologyExplorer({
  catalogs,
  onNavigateCatalog,
  initialConcept = '',
}: {
  catalogs?: readonly CatalogSummary[];
  onNavigateCatalog: (catalogId: string, datasetId: string, tab?: 'Overview', digest?: string) => void;
  initialConcept?: string;
}) {
  const federation = federationForList(catalogs ?? []);
  const [ontology, setOntology] = useState<OntologyApiResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [conceptQuery, setConceptQuery] = useState(initialConcept);
  const [catalogFilter, setCatalogFilter] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | 'identifier' | 'attribute'>('all');
  const [sharedOnly, setSharedOnly] = useState(false);
  const [hydrated, setHydrated] = useState<Record<string, CrossStackConceptOccurrence[]>>({});
  const [loadingConcepts, setLoadingConcepts] = useState<Record<string, boolean>>({});
  const [conceptErrors, setConceptErrors] = useState<Record<string, string>>({});
  const lazyControllersRef = useRef<Set<AbortController>>(new Set());

  useEffect(() => {
    const abort = new AbortController();
    for (const ctrl of lazyControllersRef.current) ctrl.abort();
    lazyControllersRef.current.clear();
    setLoading(true);
    setError('');
    setHydrated({});
    setLoadingConcepts({});
    setConceptErrors({});
    request<OntologyApiResponse>('/api/ontology?view=index', abort.signal)
      .then((res) => {
        if (!abort.signal.aborted) {
          setOntology(res);
        }
      })
      .catch((err) => {
        if (!abort.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => {
      abort.abort();
      for (const ctrl of lazyControllersRef.current) ctrl.abort();
      lazyControllersRef.current.clear();
    };
  }, [retry]);

  useEffect(() => {
    const trimmed = initialConcept.trim();
    if (!trimmed) return;
    const abort = new AbortController();
    request<OntologyApiResponse>(
      `/api/ontology?${new URLSearchParams({ concept: trimmed })}`,
      abort.signal,
    )
      .then((res) => {
        if (!abort.signal.aborted && res.concepts.length > 0) {
          setHydrated((prev) => {
            const next = { ...prev };
            for (const c of res.concepts) {
              next[c.concept] = c.occurrences;
            }
            return next;
          });
        }
      })
      .catch(() => {
        // Best-effort eager hydration for initialConcept; user can still expand manually.
      });
    return () => abort.abort();
  }, [initialConcept, retry]);

  async function loadConceptOccurrences(conceptUri: string) {
    if (Object.hasOwn(hydrated, conceptUri) || loadingConcepts[conceptUri]) return;
    const abort = new AbortController();
    lazyControllersRef.current.add(abort);
    setLoadingConcepts((prev) => ({ ...prev, [conceptUri]: true }));
    setConceptErrors((prev) => {
      if (!Object.hasOwn(prev, conceptUri)) return prev;
      const next = { ...prev };
      delete next[conceptUri];
      return next;
    });
    try {
      const res = await request<OntologyApiResponse>(
        `/api/ontology?${new URLSearchParams({ concepts: conceptUri })}`,
        abort.signal,
      );
      if (!abort.signal.aborted) {
        setHydrated((prev) => {
          const next = { ...prev };
          for (const c of res.concepts) {
            next[c.concept] = c.occurrences;
          }
          if (!Object.hasOwn(next, conceptUri)) {
            next[conceptUri] = [];
          }
          return next;
        });
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        setConceptErrors((prev) => ({
          ...prev,
          [conceptUri]: err instanceof Error ? err.message : String(err),
        }));
      }
    } finally {
      lazyControllersRef.current.delete(abort);
      if (!abort.signal.aborted) {
        setLoadingConcepts((prev) => ({ ...prev, [conceptUri]: false }));
      }
    }
  }

  const filtered = useMemo(() => {
    if (!ontology) return null;
    return filterCrossStackOntology(ontology, {
      concept: conceptQuery,
      catalogId: catalogFilter || undefined,
      kind: kindFilter === 'all' ? undefined : kindFilter,
      sharedOnly,
    });
  }, [ontology, conceptQuery, catalogFilter, kindFilter, sharedOnly]);

  const catalogTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of catalogs ?? []) {
      map.set(c.id, c.title);
      if (c.catalogId) map.set(c.catalogId, c.title);
    }
    for (const c of ontology?.catalogs ?? []) {
      map.set(c.id, c.title);
      map.set(c.catalogId, c.title);
    }
    return map;
  }, [catalogs, ontology]);

  if (loading) {
    return (
      <div className="loading-state" role="status">
        <span className="loading-line" />
        Loading cross-stack semantic ontology…
      </div>
    );
  }

  if (error || !ontology || !filtered) {
    return (
      <Notice
        title="Cross-stack ontology unavailable"
        kind="error"
        action={<button onClick={() => setRetry((n) => n + 1)}>Retry</button>}
      >
        {error || 'Could not load registered catalog concepts.'}
      </Notice>
    );
  }

  const registeredStackMap = new Set(ontology.catalogs.map((c) => c.id));

  function datasetLink({ catalogId, catalogSha256, dataset, title }: ViewerLinkEndpoint) {
    const params = new URLSearchParams({ catalog: catalogId, dataset, snapshot: catalogSha256, tab: 'Data' });
    return <a href={`/?${params}`}>{catalogTitleById.get(catalogId) ?? catalogId} · {title}</a>;
  }

  return (
    <div className="ontology-explorer">
      <Section
        title="Cross-stack semantic ontology"
        aside={
          <span className="muted">
            {filtered.summary.totalConcepts} concepts · {filtered.summary.sharedConceptCount} shared across stacks ·{' '}
            {filtered.summary.occurrenceCount} column bindings
          </span>
        }
      >
        <p className="muted">
          Canonical DDK identifier and attribute concepts mapped across registered catalogs, with SKOS equivalences and
          click-through links into each stack’s datasets.
        </p>

        {ontology.unavailable && ontology.unavailable.length > 0 && (
          <Notice title="Some registered catalogs could not be included">
            {ontology.unavailable.map((u) => `${u.id}: ${u.reason}`).join(' · ')}
          </Notice>
        )}

        <form
          className="filter-form ontology-filter-form"
          onSubmit={(e) => {
            e.preventDefault();
          }}
        >
          <label>
            Search concepts &amp; URNs
            <input
              type="search"
              value={conceptQuery}
              onChange={(e) => setConceptQuery(e.target.value)}
              placeholder="e.g. bioguide, bill-id, rin…"
            />
          </label>
          <label>
            Stack / catalog
            <select value={catalogFilter} onChange={(e) => setCatalogFilter(e.target.value)}>
              <option value="">All catalogs ({ontology.catalogs.length})</option>
              {ontology.catalogs.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.title} ({cat.conceptCount})
                </option>
              ))}
            </select>
          </label>
          <label>
            Concept kind
            <select
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value as 'all' | 'identifier' | 'attribute')}
            >
              <option value="all">All kinds</option>
              <option value="identifier">Identifier</option>
              <option value="attribute">Attribute</option>
            </select>
          </label>
          <label className="ontology-shared-toggle">
            <input
              type="checkbox"
              checked={sharedOnly}
              onChange={(e) => setSharedOnly(e.target.checked)}
            />
            Shared across stacks only
          </label>
        </form>

        {ontology.imports.length > 0 && (
          <div style={{ marginBottom: '1rem' }}>
            <strong>Declared cross-catalog imports:</strong>{' '}
            {ontology.imports.map((imp) => (
              <Badge
                key={`${imp.fromCatalogId}->${imp.peerAlias}`}
                status={imp.resolved ? 'available' : 'unknown'}
              >
                {catalogTitleById.get(imp.fromCatalogId) ?? imp.fromCatalogId} →{' '}
                {catalogTitleById.get(imp.toCatalogId) ?? imp.peerAlias} ({imp.audience})
              </Badge>
            ))}
          </div>
        )}

        {federation && (
          <p>
            <a href={federation.url}>Download the federation index</a> for pinned catalogs,
            record links and a DuckDB example that runs in both directions.
          </p>
        )}

        {!!filtered.viewerLinks?.length && (
          <details>
            <summary>Additional record links ({filtered.viewerLinks.length})</summary>
            <p>Open either dataset, select a record number and expand <strong>Related records</strong>.</p>
            <ul>
              {filtered.viewerLinks.map(({ id, source, target }) => (
                <li key={id}>{datasetLink(source)} ↔ {datasetLink(target)}</li>
              ))}
            </ul>
          </details>
        )}

        {filtered.concepts.length === 0 ? (
          <Notice title="No matching concepts">
            Try clearing your search or stack filters.
          </Notice>
        ) : (
          filtered.concepts.map((concept) => {
            const loadedOccurrences =
              concept.occurrences.length > 0 ? concept.occurrences : hydrated[concept.concept];
            const totalBindings = loadedOccurrences
              ? loadedOccurrences.length
              : (concept.occurrenceCount ?? 0);
            const isLoadingBindings = Boolean(loadingConcepts[concept.concept]);
            const bindingsError = conceptErrors[concept.concept];
            return (
              <article className="relationship concept-card" key={concept.concept}>
                <div className="relationship-route">
                  <code>{concept.concept}</code>
                  {concept.conceptKind && (
                    <Badge status="unknown">{enumLabel(concept.conceptKind)}</Badge>
                  )}
                  {concept.sharedAcrossCatalogs && (
                    <Badge status="passed">
                      Shared across {concept.catalogIds.length} stacks
                    </Badge>
                  )}
                  <span className="muted">
                    {totalBindings} {totalBindings === 1 ? 'binding' : 'bindings'}
                  </span>
                </div>
                {concept.catalogIds.length > 0 && (
                  <div
                    className="ontology-concept-catalogs"
                    style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginBottom: '0.4rem' }}
                  >
                    {concept.catalogIds.map((catId) => (
                      <Badge key={catId} status="available">
                        {catalogTitleById.get(catId) ?? catId}
                      </Badge>
                    ))}
                  </div>
                )}
                {concept.description && <p>{concept.description}</p>}
                {concept.iriTemplate && (
                  <p className="muted">
                    IRI template: <code>{concept.iriTemplate}</code>
                  </p>
                )}
                {concept.exactMatch.length > 0 && (
                  <p className="muted">
                    Exact match:{' '}
                    {concept.exactMatch.map((uri, idx) => (
                      <span key={uri}>
                        {idx > 0 ? ', ' : ''}
                        {safeLink(uri) ? (
                          <a href={safeLink(uri)} target="_blank" rel="noreferrer">
                            {uri}
                          </a>
                        ) : (
                          <code>{uri}</code>
                        )}
                      </span>
                    ))}
                  </p>
                )}
                {concept.closeMatch.length > 0 && (
                  <p className="muted">
                    Close match:{' '}
                    {concept.closeMatch.map((uri, idx) => (
                      <span key={uri}>
                        {idx > 0 ? ', ' : ''}
                        {safeLink(uri) ? (
                          <a href={safeLink(uri)} target="_blank" rel="noreferrer">
                            {uri}
                          </a>
                        ) : (
                          <code>{uri}</code>
                        )}
                      </span>
                    ))}
                  </p>
                )}
                {(() => {
                  const previewLimit = 8;
                  const renderOccurrence = (
                    occ: CrossStackConceptOccurrence,
                    idx: number,
                  ) => {
                    const canNavigate =
                      occ.resolved && occ.catalogSha256 && registeredStackMap.has(occ.catalogId);
                    return (
                      <li key={`${occ.catalogId}:${occ.dataset}:${occ.fieldPath}:${idx}`}>
                        <Badge status={canNavigate ? 'available' : 'unknown'}>
                          {catalogTitleById.get(occ.catalogId) ?? occ.catalogTitle}
                        </Badge>{' '}
                        {occ.layer && (
                          <>
                            <LayerPill layer={occ.layer} />{' '}
                          </>
                        )}
                        {canNavigate ? (
                          <a
                            className="peer-catalog-jump"
                            href={`/?catalog=${encodeURIComponent(occ.catalogId)}&dataset=${encodeURIComponent(occ.datasetId ?? occ.dataset)}&tab=Overview${occ.catalogSha256 ? `&snapshot=${encodeURIComponent(occ.catalogSha256)}` : ''}`}
                            onClick={(e) => {
                              e.preventDefault();
                              onNavigateCatalog(
                                occ.catalogId,
                                occ.datasetId ?? occ.dataset,
                                'Overview',
                                occ.catalogSha256,
                              );
                            }}
                          >
                            {occ.datasetTitle ?? occ.dataset} ↗
                          </a>
                        ) : (
                          <code>{occ.dataset}</code>
                        )}{' '}
                        · <code>{occ.fieldPath}</code>
                      </li>
                    );
                  };
                  if (loadedOccurrences !== undefined) {
                    const visible = loadedOccurrences.slice(0, previewLimit);
                    const remaining = loadedOccurrences.slice(previewLimit);
                    return (
                      <>
                        <ul>{visible.map(renderOccurrence)}</ul>
                        {remaining.length > 0 && (
                          <details className="ontology-more-bindings">
                            <summary>
                              Show {remaining.length} more column{' '}
                              {remaining.length === 1 ? 'binding' : 'bindings'} ({loadedOccurrences.length} total)
                            </summary>
                            <ul>{remaining.map((occ, idx) => renderOccurrence(occ, idx + previewLimit))}</ul>
                          </details>
                        )}
                      </>
                    );
                  }
                  if (totalBindings === 0) return null;
                  return (
                    <details
                      className="ontology-more-bindings"
                      onToggle={(e) => {
                        if (e.currentTarget.open) void loadConceptOccurrences(concept.concept);
                      }}
                    >
                      <summary>
                        Show {totalBindings} column {totalBindings === 1 ? 'binding' : 'bindings'}
                      </summary>
                      {isLoadingBindings ? (
                        <p className="muted" role="status">
                          Loading column bindings…
                        </p>
                      ) : bindingsError ? (
                        <Notice
                          title="Column bindings unavailable"
                          kind="error"
                          action={
                            <button
                              type="button"
                              onClick={() => void loadConceptOccurrences(concept.concept)}
                            >
                              Retry
                            </button>
                          }
                        >
                          {bindingsError}
                        </Notice>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void loadConceptOccurrences(concept.concept)}
                        >
                          Load column bindings
                        </button>
                      )}
                    </details>
                  );
                })()}
              </article>
            );
          })
        )}
      </Section>
    </div>
  );
}
