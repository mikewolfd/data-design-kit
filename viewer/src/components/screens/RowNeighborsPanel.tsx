import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GraphDirection, GraphNodeRefInput } from '../../domain/types';
import { request, RequestError } from '../../lib/client';
import { rowHref, trailHref, whereOf, type Stop } from '../../lib/screens/follow';
import { columnWords, count } from '../../lib/screens/names';
import {
  formatKey,
  humanizeEdgeId,
  nodeRefFromStop,
  parseDirectKey,
  stopFromGraphNode,
  type GraphPathHop,
} from '../../lib/screens/row-paths';
import type { RowExactKeyMetadata, RowGraphMetadata } from '../../lib/screens/row-source';
import type { Row } from '../../lib/screens/rows';

export type NeighborHop = GraphPathHop & { hubClass?: string | number };

export type NeighborsAnswer = {
  catalog: string;
  neighbors: NeighborHop[];
  more?: boolean;
  unread?: boolean;
  nextCursor?: string | null;
  filteredWithheld?: number;
  conduitSkips?: number;
  telemetry?: { skippedConduits?: number; conduitSkips?: number; conduitsSkipped?: number };
};

export type NeighborQuery = { dir: GraphDirection; edge: string };

export type NeighborsState =
  | { kind: 'idle' }
  | { kind: 'loading'; previous?: NeighborHop[] }
  | {
      kind: 'ready';
      answer: NeighborsAnswer;
      rows: NeighborHop[];
      activeQuery?: NeighborQuery;
      appendError?: string;
    }
  | { kind: 'unsupported' }
  | { kind: 'mismatch' }
  | { kind: 'refused' }
  | { kind: 'failed'; message: string };

const PAGE_SIZE = 20;
const TIMEOUT_MS = 15_000;

function skipCountOf(answer: NeighborsAnswer | undefined): number {
  if (!answer) return 0;
  return (
    answer.conduitSkips ??
    answer.telemetry?.conduitSkips ??
    answer.telemetry?.skippedConduits ??
    answer.telemetry?.conduitsSkipped ??
    0
  );
}

function neighborNotes(hop: NeighborHop): string[] {
  const notes: string[] = [];
  const hasStart = typeof hop.startYear === 'number';
  const hasEnd = typeof hop.endYear === 'number';
  if (hasStart && hasEnd) {
    notes.push(
      hop.startYear === hop.endYear ? `${hop.startYear}` : `${hop.startYear}–${hop.endYear}`,
    );
  } else if (hasStart) {
    notes.push(`from ${hop.startYear}`);
  } else if (hasEnd) {
    notes.push(`to ${hop.endYear}`);
  }
  if (hop.edgeState?.assumedOpen === true) notes.push('no end date given');
  if (hop.edgeState?.conflict) notes.push('sources disagree');
  if (hop.hubClass === 'conduit') notes.push('high-volume hub');
  return notes;
}

type NeighborsViewProps = {
  catalog: string;
  startStop: Stop;
  graph: RowGraphMetadata;
  state: NeighborsState;
  loadingMore: boolean;
  onFollowTrail: (stops: Stop[]) => void;
  onLoadMore: () => void;
  onRetry: () => void;
};

/** Pure presentational 1-hop graph neighbors view for SSR testing. */
export function NeighborsAnswerView({
  catalog,
  startStop,
  graph,
  state,
  loadingMore,
  onFollowTrail,
  onLoadMore,
  onRetry,
}: NeighborsViewProps) {
  if (state.kind === 'unsupported') {
    return (
      <p className="quiet small read" role="status">
        Direct neighbor inspection isn’t available for this catalog’s index.
      </p>
    );
  }
  if (state.kind === 'mismatch') {
    return (
      <p className="quiet small read" role="status">
        This data has changed since its links were last read, so neighbors can’t be checked until
        they are read again.
      </p>
    );
  }
  if (state.kind === 'refused') {
    return (
      <p className="quiet small read" role="status">
        Direct neighbor inspection isn’t permitted for this view.
      </p>
    );
  }
  if (state.kind === 'failed') {
    return (
      <p role="alert">
        {state.message}{' '}
        <button type="button" className="link strong" onClick={onRetry}>
          Try again
        </button>
      </p>
    );
  }
  if (state.kind === 'idle') return null;
  if (state.kind === 'loading' && !state.previous?.length) {
    return (
      <p className="quiet small" role="status">
        Loading direct graph neighbors…
      </p>
    );
  }
  const rows = state.kind === 'ready' ? state.rows : (state.previous ?? []);
  const answer = state.kind === 'ready' ? state.answer : undefined;
  const appendError = state.kind === 'ready' ? state.appendError : undefined;
  const skips = skipCountOf(answer);
  return (
    <div style={{ marginTop: 12 }}>
      {rows.length === 0 ? (
        <p className="quiet read" role="status">
          {answer?.unread
            ? 'There were too many links to check them all. Direct neighbors may still exist.'
            : answer?.filteredWithheld
              ? 'No direct neighbors can be shown for this view.'
              : 'No direct neighbors were found in the graph index for this direction.'}
        </p>
      ) : (
        <>
          <p className="small quiet" role="status">
            {answer?.more || answer?.unread
              ? `Showing ${count(rows.length, 'direct neighbor')} so far (more may exist).`
              : count(rows.length, 'direct neighbor')}
          </p>
          <ul className="rules begin" style={{ marginTop: 8 }}>
            {rows.map((hop, idx) => {
              const target = hop.target;
              const dsInfo = !target.external ? graph.datasets[target.dataset] : undefined;
              const stop = stopFromGraphNode(catalog, target, graph.datasets);
              const label = formatKey(target.key);
              const dsTitle = target.external
                ? target.externalCatalog
                  ? `${target.externalCatalog} · ${columnWords(target.dataset)}`
                  : columnWords(target.dataset)
                : (dsInfo?.title ?? columnWords(target.dataset));
              const notes = neighborNotes(hop);
              return (
                <li key={`${hop.edgeId}:${target.dataset}:${label}:${idx}`}>
                  <div>
                    {stop ? (
                      <>
                        <a href={rowHref(stop.place, stop.where)}>
                          <b>{label}</b>
                        </a>{' '}
                        <button
                          type="button"
                          className="link small"
                          onClick={() => onFollowTrail([startStop, stop])}
                        >
                          Open beside
                        </button>
                      </>
                    ) : (
                      <b>{label}</b>
                    )}{' '}
                    <span className="quiet small">
                      ({dsTitle}
                      {target.external ? ', external record' : ''})
                    </span>
                  </div>
                  <p className="quiet small">
                    {humanizeEdgeId(hop.edgeId, graph.edges)} ({hop.direction})
                    {notes.length > 0 && ` · ${notes.join(', ')}`}
                  </p>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {appendError && (
        <p role="alert" className="quiet small" style={{ marginTop: 8 }}>
          {appendError}
        </p>
      )}
      {answer?.nextCursor && (
        <div className="actions" style={{ marginTop: 8 }}>
          <button type="button" className="link strong" disabled={loadingMore} onClick={onLoadMore}>
            {loadingMore ? 'Loading more…' : 'Load more neighbors'}
          </button>
        </div>
      )}
      {answer?.unread && rows.length > 0 && (
        <p className="quiet small" style={{ marginTop: 8 }}>
          The index stopped before reading every link, so more neighbors may exist.
        </p>
      )}
      {Boolean(answer?.filteredWithheld) && rows.length > 0 && (
        <p className="quiet small" style={{ marginTop: 8 }}>
          Some neighbors belong to tables the publisher keeps private, so they were left out.
        </p>
      )}
      {skips > 0 && (
        <p className="quiet small" style={{ marginTop: 8 }}>
          {count(skips, 'high-volume hub link')} skipped to keep this view bounded.
        </p>
      )}
    </div>
  );
}

type NeighborsProps = {
  catalog: string;
  startStop: Stop;
  startKeys: readonly string[];
  graph: RowGraphMetadata;
  onFollowTrail: (stops: Stop[]) => void;
};

/** Interactive 1-hop Graph Neighbors inspector wired to `POST /api/graph` (`action: 'neighbors'`). */
export function RowNeighborsPanel({
  catalog,
  startStop,
  startKeys,
  graph,
  onFollowTrail,
}: NeighborsProps) {
  const startNode = useMemo(() => nodeRefFromStop(startStop, startKeys), [startStop, startKeys]);
  const [direction, setDirection] = useState<GraphDirection>('both');
  const [edgeId, setEdgeId] = useState('');
  const [state, setState] = useState<NeighborsState>({ kind: 'idle' });
  const [loadingMore, setLoadingMore] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const edgeChoices = useMemo(
    () =>
      Object.entries(graph.edges)
        .map(([id, label]) => ({ id, label }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [graph.edges],
  );

  useEffect(() => () => abortRef.current?.abort(), []);

  const fetchNeighbors = useCallback(
    async (opts: {
      cursor?: string | null;
      append?: boolean;
      dir: GraphDirection;
      edge: string;
    }) => {
      if (!startNode) return;
      abortRef.current?.abort();
      const abort = new AbortController();
      abortRef.current = abort;
      if (opts.append) setLoadingMore(true);
      else setState({ kind: 'loading' });
      try {
        const body: Record<string, unknown> = {
          catalogId: catalog,
          action: 'neighbors',
          node: startNode as GraphNodeRefInput,
          direction: opts.dir,
          limit: PAGE_SIZE,
          ...(opts.edge ? { edgeIds: [opts.edge] } : {}),
          ...(opts.cursor ? { cursor: opts.cursor } : {}),
        };
        const answer = await request<NeighborsAnswer>(
          '/api/graph',
          abort.signal,
          body,
          graph.catalogSha256 ? { 'x-ddk-catalog-sha256': graph.catalogSha256 } : undefined,
          TIMEOUT_MS,
        );
        if (abort.signal.aborted) return;
        const incoming = Array.isArray(answer.neighbors) ? answer.neighbors : [];
        setState((prev) => {
          if (opts.append && prev.kind === 'ready') {
            const mergedSkips = skipCountOf(prev.answer) + skipCountOf(answer);
            const mergedAnswer: NeighborsAnswer = {
              ...answer,
              unread: Boolean(prev.answer.unread || answer.unread),
              filteredWithheld:
                (prev.answer.filteredWithheld ?? 0) + (answer.filteredWithheld ?? 0),
              ...(mergedSkips > 0 ? { conduitSkips: mergedSkips } : {}),
            };
            delete mergedAnswer.telemetry;
            return {
              kind: 'ready',
              answer: mergedAnswer,
              rows: [...prev.rows, ...incoming],
              activeQuery: { dir: opts.dir, edge: opts.edge },
            };
          }
          return {
            kind: 'ready',
            answer,
            rows: incoming,
            activeQuery: { dir: opts.dir, edge: opts.edge },
          };
        });
      } catch (error) {
        if (abort.signal.aborted) return;
        if (opts.append) {
          const message =
            error instanceof RequestError &&
            (error.status === 409 || error.code === 'catalog_mismatch')
              ? 'This data changed before the next page loaded. Refresh to restart.'
              : error instanceof RequestError &&
                  (error.status === 403 || error.code === 'disclosure_refused')
                ? 'Loading more neighbors isn’t permitted for this view.'
                : 'Couldn’t load the next page of neighbors. Showing the previous results.';
          setState((prev) => (prev.kind === 'ready' ? { ...prev, appendError: message } : prev));
          return;
        }
        if (error instanceof RequestError) {
          if (error.status === 501 || error.code === 'search_not_supported') {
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
        setState({ kind: 'failed', message: 'We couldn’t load direct graph neighbors just now.' });
      } finally {
        if (!abort.signal.aborted) setLoadingMore(false);
      }
    },
    [catalog, graph.catalogSha256, startNode],
  );

  if (!startNode) return null;

  return (
    <section className="section" aria-labelledby="row-neighbors-heading">
      <div className="head">
        <h2 id="row-neighbors-heading">Inspect direct graph neighbors</h2>
        <p className="quiet">1-hop links straight from the graph index</p>
      </div>
      <form
        className="find-value"
        onSubmit={(event) => {
          event.preventDefault();
          void fetchNeighbors({ dir: direction, edge: edgeId });
        }}
      >
        <label>
          <span>Direction</span>
          <select
            className="pick"
            value={direction}
            onChange={(event) => {
              abortRef.current?.abort();
              setDirection(event.target.value as GraphDirection);
              setState({ kind: 'idle' });
            }}
          >
            <option value="both">Both directions</option>
            <option value="out">Outgoing</option>
            <option value="in">Incoming</option>
          </select>
        </label>
        {edgeChoices.length > 0 && (
          <label>
            <span>Link type</span>
            <select
              className="pick"
              value={edgeId}
              onChange={(event) => {
                abortRef.current?.abort();
                setEdgeId(event.target.value);
                setState({ kind: 'idle' });
              }}
            >
              <option value="">All link types</option>
              {edgeChoices.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <button type="submit" className="main" disabled={state.kind === 'loading'}>
          {state.kind === 'loading'
            ? 'Loading…'
            : state.kind === 'ready'
              ? 'Refresh'
              : 'Inspect neighbors'}
        </button>
      </form>
      <NeighborsAnswerView
        catalog={catalog}
        startStop={startStop}
        graph={graph}
        state={state}
        loadingMore={loadingMore}
        onFollowTrail={onFollowTrail}
        onLoadMore={() => {
          if (state.kind === 'ready' && state.answer.nextCursor && state.activeQuery) {
            void fetchNeighbors({
              cursor: state.answer.nextCursor,
              append: true,
              dir: state.activeQuery.dir,
              edge: state.activeQuery.edge,
            });
          }
        }}
        onRetry={() => void fetchNeighbors({ dir: direction, edge: edgeId })}
      />
    </section>
  );
}

export type ResolveMatch = {
  dataset: string;
  primaryKey: (string | number)[] | null;
  recordStatus?: string;
  ambiguous?: boolean;
  successorKey?: unknown;
  locator?: { catalogId: string; dataset: string; primaryKey?: Row };
};

export type ResolveAnswer = {
  catalog: string;
  matches: ResolveMatch[];
  more?: boolean;
  unread?: boolean;
};

export type ResolveState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; answer: ResolveAnswer }
  | { kind: 'unsupported' }
  | { kind: 'mismatch' }
  | { kind: 'refused' }
  | { kind: 'failed'; message: string };

/** Pure presentational exact-key resolve view for SSR testing. */
export function ResolveAnswerView({ state }: { state: ResolveState }) {
  if (state.kind === 'idle') return null;
  if (state.kind === 'loading') {
    return (
      <p className="quiet small" role="status">
        Looking up key…
      </p>
    );
  }
  if (state.kind === 'unsupported') {
    return (
      <p className="quiet small read" role="status">
        Exact secondary-key lookup isn’t available for this catalog.
      </p>
    );
  }
  if (state.kind === 'mismatch') {
    return (
      <p className="quiet small read" role="status">
        This catalog has changed since its key index was built.
      </p>
    );
  }
  if (state.kind === 'refused') {
    return (
      <p className="quiet small read" role="status">
        Exact secondary-key lookup isn’t permitted for this view.
      </p>
    );
  }
  if (state.kind === 'failed') {
    return (
      <p role="alert" className="quiet small">
        {state.message}
      </p>
    );
  }
  const { matches, more, unread } = state.answer;
  if (!matches.length) {
    return (
      <p className="quiet read" role="status" style={{ marginTop: 8 }}>
        {unread
          ? 'The key lookup stopped early, so a match may still exist.'
          : 'No row matches that key in the index.'}
      </p>
    );
  }
  return (
    <div style={{ marginTop: 12 }}>
      <p className="small quiet" role="status">
        {more || unread
          ? `At least ${count(matches.length, 'match')}`
          : count(matches.length, 'match')}
      </p>
      <ul className="rules begin" style={{ marginTop: 8 }}>
        {matches.map((match, idx) => {
          const where =
            match.locator?.primaryKey &&
            whereOf(match.locator.primaryKey, Object.keys(match.locator.primaryKey));
          const href =
            where && match.locator
              ? trailHref([
                  {
                    place: { catalog: match.locator.catalogId, dataset: match.locator.dataset },
                    where,
                  },
                ])
              : undefined;
          const label = match.primaryKey ? formatKey(match.primaryKey) : match.dataset;
          return (
            <li key={`${match.dataset}:${label}:${idx}`}>
              <b>{href ? <a href={href}>{label}</a> : label}</b>
              {match.recordStatus && <span className="quiet small"> · {match.recordStatus}</span>}
              {match.ambiguous && <span className="quiet small"> · ambiguous key</span>}
              {match.successorKey !== undefined && match.successorKey !== null && (
                <span className="quiet small">
                  {' '}
                  · replaced by{' '}
                  {Array.isArray(match.successorKey)
                    ? formatKey(match.successorKey as (string | number)[])
                    : String(match.successorKey)}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {unread && (
        <p className="quiet small" style={{ marginTop: 8 }}>
          The key index stopped early, so additional matches may exist.
        </p>
      )}
    </div>
  );
}

/** Interactive exact secondary-key lookup wired to `POST /api/resolve`. */
export function RowResolveLookup({
  catalog,
  exactKey,
}: {
  catalog: string;
  exactKey: RowExactKeyMetadata;
}) {
  const datasetOptions = useMemo(
    () =>
      Object.entries(exactKey.datasets)
        .map(([alias, info]) => ({ alias, title: info.title, lookupIndexes: info.lookupIndexes }))
        .sort((a, b) => a.title.localeCompare(b.title)),
    [exactKey.datasets],
  );
  const [dataset, setDataset] = useState(datasetOptions[0]?.alias ?? '');
  const activeDataset =
    datasetOptions.find((entry) => entry.alias === dataset) ?? datasetOptions[0];
  const [indexName, setIndexName] = useState(activeDataset?.lookupIndexes[0]?.name ?? '');
  const [keyText, setKeyText] = useState('');
  const [inputError, setInputError] = useState('');
  const [state, setState] = useState<ResolveState>({ kind: 'idle' });
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => {
    if (activeDataset && !activeDataset.lookupIndexes.some((idx) => idx.name === indexName)) {
      setIndexName(activeDataset.lookupIndexes[0]?.name ?? '');
    }
  }, [activeDataset, indexName]);

  if (!activeDataset) return null;
  const activeIndex =
    activeDataset.lookupIndexes.find((idx) => idx.name === indexName) ??
    activeDataset.lookupIndexes[0];
  if (!activeIndex) return null;

  const handleSubmit = async (event: { preventDefault(): void }) => {
    event.preventDefault();
    setInputError('');
    const parsed = parseDirectKey(keyText, activeIndex.fields.length);
    if (!parsed) {
      setInputError(
        activeIndex.fields.length === 1
          ? `Enter a value for ${activeIndex.fields[0]}.`
          : `Enter ${activeIndex.fields.length} comma-separated values (${activeIndex.fields.join(', ')}).`,
      );
      return;
    }
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    setState({ kind: 'loading' });
    try {
      const answer = await request<ResolveAnswer>(
        '/api/resolve',
        abort.signal,
        {
          catalogId: catalog,
          dataset: activeDataset.alias,
          indexName: activeIndex.name,
          key: parsed.length === 1 ? parsed[0] : parsed,
          limit: 10,
        },
        undefined,
        TIMEOUT_MS,
      );
      if (abort.signal.aborted) return;
      setState({ kind: 'ready', answer });
    } catch (error) {
      if (abort.signal.aborted) return;
      if (error instanceof RequestError) {
        if (error.status === 501 || error.code === 'search_not_supported') {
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
      setState({ kind: 'failed', message: 'We couldn’t look up that key just now.' });
    }
  };

  return (
    <section className="section" aria-labelledby="row-resolve-heading">
      <div className="head">
        <h2 id="row-resolve-heading">Look up a row by secondary key</h2>
        <p className="quiet">Checks indexed identifiers directly via the key index</p>
      </div>
      <form className="find-value" onSubmit={(event) => void handleSubmit(event)}>
        <label>
          <span>Table</span>
          <select
            className="pick"
            value={activeDataset.alias}
            onChange={(event) => {
              abortRef.current?.abort();
              setDataset(event.target.value);
              setState({ kind: 'idle' });
              setInputError('');
            }}
          >
            {datasetOptions.map((item) => (
              <option key={item.alias} value={item.alias}>
                {item.title}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Index</span>
          <select
            className="pick"
            value={activeIndex.name}
            onChange={(event) => {
              abortRef.current?.abort();
              setIndexName(event.target.value);
              setState({ kind: 'idle' });
              setInputError('');
            }}
          >
            {activeDataset.lookupIndexes.map((idx) => (
              <option key={idx.name} value={idx.name}>
                {idx.name} ({idx.fields.join(', ')})
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{activeIndex.fields.join(', ')}</span>
          <input
            type="text"
            className="pick"
            value={keyText}
            placeholder={
              activeIndex.fields.length === 1 ? 'Exact value' : activeIndex.fields.join(', ')
            }
            onChange={(event) => {
              setKeyText(event.target.value);
              setInputError('');
            }}
          />
        </label>
        <button
          type="submit"
          className="main"
          disabled={!keyText.trim() || state.kind === 'loading'}
        >
          {state.kind === 'loading' ? 'Looking…' : 'Look up key'}
        </button>
        {inputError && <p role="alert">{inputError}</p>}
      </form>
      <ResolveAnswerView state={state} />
    </section>
  );
}
