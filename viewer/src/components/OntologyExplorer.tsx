import { federationForList } from '../../deployments/spicygov';
import { useEffect, useMemo, useState } from 'react';
import type { CatalogSummary } from '../domain/types';
import { request } from '../lib/client';
import { safeLink } from '../lib/display';
import { enumLabel } from '../lib/content';
import {
  filterCrossStackOntology,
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

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setError('');
    request<OntologyApiResponse>('/api/ontology', abort.signal)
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
    return () => abort.abort();
  }, [retry]);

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
                </div>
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
                    occ: (typeof concept.occurrences)[number],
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
                  const visible = concept.occurrences.slice(0, previewLimit);
                  const remaining = concept.occurrences.slice(previewLimit);
                  return (
                    <>
                      <ul>{visible.map(renderOccurrence)}</ul>
                      {remaining.length > 0 && (
                        <details className="ontology-more-bindings">
                          <summary>
                            Show {remaining.length} more column{' '}
                            {remaining.length === 1 ? 'binding' : 'bindings'} ({concept.occurrences.length} total)
                          </summary>
                          <ul>{remaining.map((occ, idx) => renderOccurrence(occ, idx + previewLimit))}</ul>
                        </details>
                      )}
                    </>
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
