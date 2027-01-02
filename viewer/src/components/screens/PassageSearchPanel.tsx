/** Interactive full-text passages search panel calling POST /api/passages with safe #page=N source links. */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildSafePageAnchorUrl,
  resolveProvenanceBadge,
  safeHttpUrl,
  shouldShowProvenanceBadge,
} from '../../lib/browser/candor-badges';
import type { PassageDocHit, PassagesSearchResponse } from '../../lib/browser/wire-contracts';
import { request, RequestError } from '../../lib/client';
import { CoverageCandorBanner } from './CoverageCandorBanner';
import { ProvenanceBadge } from './ProvenanceBadge';

export type PassagePanelState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; response: PassagesSearchResponse }
  | { kind: 'unsupported' }
  | { kind: 'refused' }
  | { kind: 'failed'; message: string };

export type PassageSearchPanelProps = {
  catalogId: string;
  catalogs?: ReadonlyArray<{ id: string; title: string }>;
  dataset?: string;
  initialQuery?: string;
  citizenMode?: boolean;
  showUnverifiedLeads?: boolean;
  initialState?: PassagePanelState;
};

function resolveDocLink(doc: PassageDocHit): { href: string; label: string } | undefined {
  const pageNumber = doc.citations?.pageNumber ?? doc.pageNumber;
  const fromSource = buildSafePageAnchorUrl(doc.citations?.sourceUrl, pageNumber);
  const fromCitationAnchor = buildSafePageAnchorUrl(doc.citations?.pageAnchorUrl, pageNumber);
  const fromAnchor = buildSafePageAnchorUrl(doc.pageAnchorUrl, pageNumber);
  const href =
    fromSource ?? fromCitationAnchor ?? fromAnchor ?? safeHttpUrl(doc.citations?.sourceUrl);
  if (!href) return undefined;
  return {
    href,
    label:
      typeof pageNumber === 'number' && Number.isSafeInteger(pageNumber) && pageNumber >= 1
        ? `Open source (page ${pageNumber})`
        : 'Open source',
  };
}

export function PassageResultsView({
  state,
  citizenMode = false,
  showUnverifiedLeads = false,
  onRetry,
}: {
  state: PassagePanelState;
  citizenMode?: boolean;
  showUnverifiedLeads?: boolean;
  onRetry?: () => void;
}) {
  if (state.kind === 'idle') return null;
  if (state.kind === 'loading') {
    return (
      <p className="quiet small" role="status" style={{ marginTop: 12 }}>
        Searching full-text passages…
      </p>
    );
  }
  if (state.kind === 'unsupported') {
    return (
      <p className="quiet small" role="status" style={{ marginTop: 12 }}>
        Passage search is not enabled for this catalog yet.
      </p>
    );
  }
  if (state.kind === 'refused') {
    return (
      <p className="quiet small" role="status" style={{ marginTop: 12 }}>
        Passage search isn’t permitted for this view.
      </p>
    );
  }
  if (state.kind === 'failed') {
    return (
      <p role="alert" className="quiet small" style={{ marginTop: 12 }}>
        {state.message}{' '}
        {onRetry && (
          <button type="button" className="link strong" onClick={onRetry}>
            Try again
          </button>
        )}
      </p>
    );
  }

  const { response } = state;
  const docs = Array.isArray(response.docs) ? response.docs : [];
  const visibleDocs = docs.filter((doc) =>
    shouldShowProvenanceBadge(
      resolveProvenanceBadge(doc.provenance ?? 'ASSERTED', { citizenMode }),
      {
        citizenMode,
        showUnverifiedLeads,
      },
    ),
  );
  const hiddenLeadCount = docs.length - visibleDocs.length;
  return (
    <div style={{ marginTop: 12 }}>
      <CoverageCandorBanner
        {...(response.coverageCandor ? { coverageCandor: response.coverageCandor } : {})}
        catalogId={response.catalog}
        datasets={
          response.dataset
            ? [response.dataset]
            : visibleDocs.flatMap((d) => (d.dataset ? [d.dataset] : []))
        }
      />
      {hiddenLeadCount > 0 && (
        <p
          className="quiet small"
          role="note"
          data-hidden-leads={hiddenLeadCount}
          style={{ marginTop: 8 }}
        >
          {hiddenLeadCount} unverified {hiddenLeadCount === 1 ? 'lead is' : 'leads are'} hidden in
          default citizen mode.
        </p>
      )}
      {visibleDocs.length === 0 ? (
        <p className="quiet small" role="status" style={{ marginTop: 12 }}>
          No matching passages found.
        </p>
      ) : (
        <ol className="rules begin" style={{ marginTop: 12 }}>
          {visibleDocs.map((doc) => {
            const link = resolveDocLink(doc);
            const citation = doc.citations;
            const title = citation?.title?.trim() || `Document ${doc.docId}`;
            const pageCount = citation?.pageCount ?? doc.pageCount;
            const pageNumber = citation?.pageNumber ?? doc.pageNumber;
            const snippet = citation?.snippet?.trim();
            return (
              <li key={`${doc.docId}-${doc.passageId ?? 0}`}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                  <b>{title}</b>
                  {doc.dataset && <span className="quiet small">{doc.dataset}</span>}
                  <ProvenanceBadge
                    provenance={doc.provenance ?? 'ASSERTED'}
                    citizenMode={citizenMode}
                    showUnverifiedLeads={showUnverifiedLeads}
                  />
                </div>
                {(citation?.section || pageNumber !== undefined) && (
                  <p className="quiet small" style={{ marginTop: 2 }}>
                    {[
                      citation?.section,
                      typeof pageNumber === 'number' && pageNumber >= 1
                        ? `Page ${pageNumber}${typeof pageCount === 'number' && pageCount >= pageNumber ? ` of ${pageCount}` : ''}`
                        : undefined,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                )}
                {snippet && <p className="read hit-excerpt">{snippet}</p>}
                {link && (
                  <a className="small hit-source" href={link.href} rel="noopener noreferrer">
                    {link.label}
                  </a>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

export function PassageSearchPanel({
  catalogId: initialCatalogId,
  catalogs,
  dataset: initialDataset = '',
  initialQuery = '',
  citizenMode = false,
  showUnverifiedLeads = false,
  initialState = { kind: 'idle' },
}: PassageSearchPanelProps) {
  const [catalogId, setCatalogId] = useState(initialCatalogId);
  const [dataset, setDataset] = useState(initialDataset);
  const [query, setQuery] = useState(initialQuery);
  const [corpusFilter, setCorpusFilter] = useState('');
  const [state, setState] = useState<PassagePanelState>(initialState);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => {
    setCatalogId(initialCatalogId);
  }, [initialCatalogId]);

  const runSearch = useCallback(async () => {
    const trimmed = query.trim();
    if (!trimmed || !catalogId) return;
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    setState({ kind: 'loading' });
    const filters: Record<string, string[]> = {};
    if (corpusFilter.trim()) {
      const idx = corpusFilter.indexOf('=');
      if (idx > 0) {
        const key = corpusFilter.slice(0, idx).trim();
        const val = corpusFilter.slice(idx + 1).trim();
        if (key && val) filters[key] = [val];
      }
    }
    try {
      const response = await request<PassagesSearchResponse>(
        '/api/passages',
        abort.signal,
        {
          catalogId,
          ...(dataset.trim() ? { dataset: dataset.trim() } : {}),
          query: trimmed,
          topK: 10,
          ...(Object.keys(filters).length > 0 ? { filters } : {}),
        },
        undefined,
        20_000,
      );
      if (abort.signal.aborted) return;
      setState({ kind: 'ready', response });
    } catch (error) {
      if (abort.signal.aborted) return;
      if (error instanceof RequestError) {
        if (error.status === 501 || error.code === 'search_not_supported') {
          setState({ kind: 'unsupported' });
          return;
        }
        if (error.status === 403 || error.code === 'disclosure_refused') {
          setState({ kind: 'refused' });
          return;
        }
      }
      setState({ kind: 'failed', message: 'We couldn’t run passage search just now.' });
    }
  }, [catalogId, corpusFilter, dataset, query]);

  return (
    <section className="section passage-search-panel" aria-labelledby="passage-search-heading">
      <div className="head">
        <h2 id="passage-search-heading">Search inside document passages</h2>
        <p className="quiet">Matches excerpts with direct #page=N source anchors</p>
      </div>
      <form
        className="find-value"
        onSubmit={(event) => {
          event.preventDefault();
          void runSearch();
        }}
      >
        {catalogs && catalogs.length > 1 && (
          <label>
            <span>Catalog</span>
            <select
              className="pick"
              value={catalogId}
              onChange={(event) => setCatalogId(event.target.value)}
            >
              {catalogs.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          <span>Passage query</span>
          <input
            type="search"
            className="pick"
            value={query}
            placeholder="e.g. nursing home staffing minimum"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label>
          <span>Dataset (optional)</span>
          <input
            type="text"
            className="pick"
            value={dataset}
            placeholder="e.g. federal-register"
            onChange={(event) => setDataset(event.target.value)}
          />
        </label>
        <label>
          <span>Filter (optional key=value)</span>
          <input
            type="text"
            className="pick"
            value={corpusFilter}
            placeholder="e.g. State_Abbr=CA"
            onChange={(event) => setCorpusFilter(event.target.value)}
          />
        </label>
        <button
          type="submit"
          className="main"
          disabled={!query.trim() || !catalogId || state.kind === 'loading'}
        >
          {state.kind === 'loading' ? 'Searching…' : 'Search passages'}
        </button>
      </form>
      <PassageResultsView
        state={state}
        citizenMode={citizenMode}
        showUnverifiedLeads={showUnverifiedLeads}
        onRetry={() => void runSearch()}
      />
    </section>
  );
}
