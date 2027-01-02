import { useCallback, useEffect, useRef, useState } from 'react';
import { request, RequestError } from '../../lib/client';
import { columnWords, count } from '../../lib/screens/names';

import type {
  DateHistogram,
  FacetResponseV3,
  NumericHistogram,
} from '../../lib/browser/wire-contracts';
import { HistogramCharts } from './HistogramCharts';

export type FacetBucket = { value: string; count: number };
export type FacetStats = {
  presentCount?: number;
  missingCount?: number;
  valuesComplete?: boolean;
};

export type FacetResponse = FacetResponseV3 & {
  dateHistograms?: Record<string, DateHistogram>;
  numericHistograms?: Record<string, NumericHistogram>;
};

export type FacetPanelState =
  | { kind: 'idle' }
  | { kind: 'loading'; previous?: FacetResponse }
  | { kind: 'ready'; answer: FacetResponse }
  | { kind: 'unsupported' }
  | { kind: 'mismatch' }
  | { kind: 'refused' }
  | { kind: 'failed'; message: string };

const FACET_LIMIT = 12;
const FACET_TIMEOUT_MS = 15_000;

export function toggleFacetValue(
  filters: Record<string, string[]>,
  field: string,
  value: string,
): Record<string, string[]> {
  const existing = filters[field] ?? [];
  const nextValues = existing.includes(value)
    ? existing.filter((item) => item !== value)
    : [...existing, value];
  const next = { ...filters };
  if (nextValues.length > 0) next[field] = nextValues;
  else delete next[field];
  return next;
}

export function activeFilterCount(filters: Record<string, string[]>): number {
  return Object.values(filters).reduce((sum, items) => sum + items.length, 0);
}

type ViewProps = {
  state: FacetPanelState;
  filters: Record<string, string[]>;
  onOpen: () => void;
  onToggle: (field: string, value: string) => void;
  onClear: () => void;
  onRetry: () => void;
};

/** Pure presentational facet-filter view so SSR tests can verify every state cleanly. */
export function FacetPanelView({ state, filters, onOpen, onToggle, onClear, onRetry }: ViewProps) {
  const activeCount = activeFilterCount(filters);
  if (state.kind === 'unsupported') return null;

  if (state.kind === 'idle') {
    return (
      <div className="actions" style={{ marginTop: 8 }}>
        <button type="button" className="link small" onClick={onOpen}>
          Filter by field
        </button>
      </div>
    );
  }

  if (state.kind === 'mismatch') {
    return (
      <div style={{ marginTop: 8 }}>
        <p className="quiet small read" role="status">
          This table’s search index belongs to a different copy of the catalog, so filters can’t be
          applied right now.
        </p>
        {activeCount > 0 && (
          <div className="actions" style={{ marginTop: 4 }}>
            <button type="button" className="link small strong" onClick={onClear}>
              Clear {count(activeCount, 'filter')}
            </button>
          </div>
        )}
      </div>
    );
  }

  if (state.kind === 'refused') {
    return (
      <div style={{ marginTop: 8 }}>
        <p className="quiet small read" role="status">
          Field filters aren’t available for this view.
        </p>
        {activeCount > 0 && (
          <div className="actions" style={{ marginTop: 4 }}>
            <button type="button" className="link small strong" onClick={onClear}>
              Clear {count(activeCount, 'filter')}
            </button>
          </div>
        )}
      </div>
    );
  }

  if (state.kind === 'failed') {
    return (
      <div style={{ marginTop: 8 }}>
        <p className="quiet small read" role="status">
          {state.message}{' '}
          <button type="button" className="link strong" onClick={onRetry}>
            Try again
          </button>
        </p>
        {activeCount > 0 && (
          <div className="actions" style={{ marginTop: 4 }}>
            <button type="button" className="link small strong" onClick={onClear}>
              Clear {count(activeCount, 'filter')}
            </button>
          </div>
        )}
      </div>
    );
  }

  const answer = state.kind === 'ready' ? state.answer : state.previous;
  const entries = answer
    ? Object.entries(answer.facets).filter(
        ([, buckets]) => Array.isArray(buckets) && buckets.length > 0,
      )
    : [];
  const lowerBound = Boolean(answer?.queryConditioned && answer.matchedComplete === false);
  const partialShards = Boolean(answer?.unavailableShards && answer.unavailableShards > 0);
  const summaryParts: string[] = [];
  if (lowerBound) {
    summaryParts.push(
      typeof answer?.matchedDocIds === 'number'
        ? `Filter counts cover the first ${count(answer.matchedDocIds, 'matching row')} read.`
        : 'Filter counts cover only a subset of matching rows read.',
    );
  } else if (typeof answer?.totalMatching === 'number') {
    summaryParts.push(`${count(answer.totalMatching, 'matching row')} counted.`);
  }
  if (partialShards) {
    summaryParts.push('Part of the index could not supply filter counts.');
  }

  return (
    <div style={{ marginTop: 12 }} role="region" aria-label="Filter matching rows">
      {state.kind === 'loading' && !answer && (
        <p className="quiet small" role="status">
          Loading field filters…
        </p>
      )}
      {answer && entries.length === 0 && (
        <p className="quiet small" role="status">
          No field filters are indexed for these matching rows.
        </p>
      )}
      {entries.map(([field, buckets]) => {
        const selected = new Set(filters[field] ?? []);
        const stats = answer?.facetStats?.[field];
        const fieldNotes: string[] = [];
        if (stats?.valuesComplete === false) fieldNotes.push('top values shown');
        if (typeof stats?.missingCount === 'number' && stats.missingCount > 0) {
          fieldNotes.push(`${stats.missingCount.toLocaleString('en-US')} missing`);
        }
        return (
          <div key={field} style={{ marginTop: 8 }}>
            <p className="small quiet" style={{ marginBottom: 4 }}>
              <b>{columnWords(field)}</b>
              {fieldNotes.length > 0 && ` (${fieldNotes.join(', ')})`}
            </p>
            <div className="tags" role="group" aria-label={`Filter by ${columnWords(field)}`}>
              {buckets.map((bucket) => {
                const pressed = selected.has(bucket.value);
                return (
                  <button
                    key={bucket.value}
                    type="button"
                    className="tag"
                    aria-pressed={pressed}
                    onClick={() => onToggle(field, bucket.value)}
                  >
                    {bucket.value || '(empty)'}{' '}
                    <span className="quiet">{bucket.count.toLocaleString('en-US')}</span>
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
      {answer && (
        <HistogramCharts
          {...(answer.dateHistograms ? { dateHistograms: answer.dateHistograms } : {})}
          {...(answer.numericHistograms ? { numericHistograms: answer.numericHistograms } : {})}
          {...(answer.minCellCount !== undefined ? { minCellCount: answer.minCellCount } : {})}
          {...(answer.suppressedCells !== undefined
            ? { suppressedCells: answer.suppressedCells }
            : {})}
        />
      )}
      {summaryParts.length > 0 && (
        <p className="quiet small read" role="status" style={{ marginTop: 8 }}>
          {summaryParts.join(' ')}
        </p>
      )}
      {activeCount > 0 && (
        <div className="actions" style={{ marginTop: 8 }}>
          <button type="button" className="link small strong" onClick={onClear}>
            Clear {count(activeCount, 'filter')}
          </button>
        </div>
      )}
    </div>
  );
}

type Props = {
  catalogId: string;
  dataset: string;
  query: string;
  filters: Record<string, string[]>;
  minCellCount?: number;
  dateIntervals?: Record<string, 'year' | 'quarter' | 'month' | 'week' | 'day'>;
  numericHistograms?: Record<string, { bins?: number; min?: number; max?: number }>;
  onFiltersChange: (next: Record<string, string[]>) => void;
};

/** Lazy query-conditioned facet filter panel wired to `POST /api/facets`. */
export function RowFacets({
  catalogId,
  dataset,
  query,
  filters,
  minCellCount,
  dateIntervals,
  numericHistograms,
  onFiltersChange,
}: Props) {
  const [state, setState] = useState<FacetPanelState>({ kind: 'idle' });
  const abortRef = useRef<AbortController | null>(null);
  const lastAnswerRef = useRef<FacetResponse | undefined>(undefined);

  const loadFacets = useCallback(
    async (activeFilters: Record<string, string[]>) => {
      abortRef.current?.abort();
      const abort = new AbortController();
      abortRef.current = abort;
      setState({
        kind: 'loading',
        ...(lastAnswerRef.current ? { previous: lastAnswerRef.current } : {}),
      });
      try {
        const body: Record<string, unknown> = {
          catalogId,
          dataset,
          limit: FACET_LIMIT,
          ...(query ? { query } : {}),
          ...(Object.keys(activeFilters).length > 0 ? { filters: activeFilters } : {}),
          ...(minCellCount !== undefined ? { minCellCount } : {}),
          ...(dateIntervals && Object.keys(dateIntervals).length > 0 ? { dateIntervals } : {}),
          ...(numericHistograms && Object.keys(numericHistograms).length > 0
            ? { numericHistograms }
            : {}),
        };
        const answer = await request<FacetResponse>(
          '/api/facets',
          abort.signal,
          body,
          undefined,
          FACET_TIMEOUT_MS,
        );
        if (abort.signal.aborted) return;
        if (!answer || typeof answer.facets !== 'object' || Array.isArray(answer.facets)) {
          setState({
            kind: 'failed',
            message: 'Filter counts didn’t arrive in a readable format.',
          });
          return;
        }
        lastAnswerRef.current = answer;
        setState({ kind: 'ready', answer });
      } catch (error) {
        if (abort.signal.aborted) return;
        if (error instanceof RequestError) {
          if (
            error.status === 501 ||
            error.code === 'search_not_supported' ||
            error.status === 404
          ) {
            setState({ kind: 'unsupported' });
            return;
          }
          if (error.status === 409 || error.code === 'catalog_mismatch') {
            setState({ kind: 'mismatch' });
            return;
          }
          if (error.status === 403 || error.code === 'disclosure_refused') {
            setState({ kind: 'refused' });
            return;
          }
        }
        setState({ kind: 'failed', message: 'We couldn’t load field filters just now.' });
      }
    },
    [catalogId, dataset, dateIntervals, minCellCount, numericHistograms, query],
  );

  useEffect(() => {
    abortRef.current?.abort();
    lastAnswerRef.current = undefined;
    setState({ kind: 'idle' });
    return () => abortRef.current?.abort();
  }, [catalogId, dataset, query]);

  const handleToggle = (field: string, value: string) => {
    const next = toggleFacetValue(filters, field, value);
    onFiltersChange(next);
    void loadFacets(next);
  };

  const handleClear = () => {
    onFiltersChange({});
    void loadFacets({});
  };

  return (
    <FacetPanelView
      state={state}
      filters={filters}
      onOpen={() => void loadFacets(filters)}
      onToggle={handleToggle}
      onClear={handleClear}
      onRetry={() => void loadFacets(filters)}
    />
  );
}
