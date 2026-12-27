import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Strand } from '../../../style-guide/src/components/Strand';
import { request, RequestError } from '../../lib/client';
import type { Stop } from '../../lib/screens/follow';
import { count } from '../../lib/screens/names';
import {
  formatKey,
  nodeRefFromStop,
  parseDirectKey,
  pathToStrandNodes,
  pathToTrailStops,
  sameNodeRef,
  targetFromSearchHit,
  type GraphPathAnswer,
  type SearchRowHit,
  type TargetCandidate,
} from '../../lib/screens/row-paths';
import type { RowGraphMetadata } from '../../lib/screens/row-source';
import type { GraphNodeRefInput } from '../../domain/types';

type Props = {
  catalog: string;
  startStop: Stop;
  startTitle: string;
  startDatasetTitle: string;
  startKeys: readonly string[];
  graph: RowGraphMetadata;
  onFollowTrail: (stops: Stop[]) => void;
};

type SearchState =
  | { kind: 'idle' }
  | { kind: 'searching'; query: string }
  | { kind: 'found'; query: string; candidates: TargetCandidate[] }
  | { kind: 'failed'; query: string; message: string };

type PathState =
  | { kind: 'idle' }
  | { kind: 'looking'; target: TargetCandidate; hops: number }
  | { kind: 'found'; target: TargetCandidate; hops: number; answer: GraphPathAnswer }
  | { kind: 'failed'; target: TargetCandidate; hops: number; message: string };

/** Finds shortest multi-step connections (up to 6 hops via bidirectional search) between the open row and any other row in the catalog. */
export function RowPathFinder({
  catalog,
  startStop,
  startTitle,
  startDatasetTitle,
  startKeys,
  graph,
  onFollowTrail,
}: Props) {
  const startNode = useMemo(() => nodeRefFromStop(startStop, startKeys), [startStop, startKeys]);
  const maxAllowed = Math.max(2, Math.min(6, graph.maxHops));
  const hopChoices = useMemo(
    () => Array.from({ length: maxAllowed - 1 }, (_, idx) => idx + 2),
    [maxAllowed],
  );
  const datasetOptions = useMemo(
    () =>
      Object.entries(graph.datasets)
        .map(([alias, info]) => ({ alias, title: info.title, keys: info.keys }))
        .sort((a, b) => a.title.localeCompare(b.title)),
    [graph.datasets],
  );

  const [query, setQuery] = useState('');
  const [maxHops, setMaxHops] = useState(maxAllowed);
  const [searchState, setSearchState] = useState<SearchState>({ kind: 'idle' });
  const [selected, setSelected] = useState<TargetCandidate>();
  const [pathState, setPathState] = useState<PathState>({ kind: 'idle' });
  const [directDataset, setDirectDataset] = useState(datasetOptions[0]?.alias ?? '');
  const [directKey, setDirectKey] = useState('');
  const [directError, setDirectError] = useState('');

  const searchAbort = useRef<AbortController | null>(null);
  const pathAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    setMaxHops(maxAllowed);
  }, [maxAllowed]);

  useEffect(() => {
    if (!directDataset && datasetOptions[0]) setDirectDataset(datasetOptions[0].alias);
  }, [directDataset, datasetOptions]);

  useEffect(() => {
    return () => {
      searchAbort.current?.abort();
      pathAbort.current?.abort();
    };
  }, []);

  const runPathSearch = useCallback(
    async (target: TargetCandidate, hops: number) => {
      if (!startNode) return;
      pathAbort.current?.abort();
      const abort = new AbortController();
      pathAbort.current = abort;
      setSelected(target);
      setPathState({ kind: 'looking', target, hops });
      try {
        const answer = await request<GraphPathAnswer>('/api/graph', abort.signal, {
          catalogId: catalog,
          action: 'paths',
          start: startNode,
          target: target.node,
          maxHops: hops,
          direction: 'both',
          limit: 5,
        });
        if (abort.signal.aborted) return;
        setPathState({ kind: 'found', target, hops, answer });
      } catch (error) {
        if (abort.signal.aborted) return;
        const message =
          error instanceof RequestError && error.code === 'catalog_mismatch'
            ? 'This catalog changed after its links were prepared, so paths can’t be checked until they are prepared again.'
            : 'We couldn’t check for paths just now. A connection may still exist.';
        setPathState({ kind: 'failed', target, hops, message });
      }
    },
    [catalog, startNode],
  );

  const handleSearchSubmit = async (event: { preventDefault(): void }) => {
    event.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    searchAbort.current?.abort();
    const abort = new AbortController();
    searchAbort.current = abort;
    setSearchState({ kind: 'searching', query: trimmed });
    try {
      const found = await request<{ results?: SearchRowHit[] }>(
        `/api/search?${new URLSearchParams({ catalogId: catalog, q: trimmed, limit: '8' })}`,
        abort.signal,
        undefined,
        undefined,
        20_000,
      );
      if (abort.signal.aborted) return;
      const seen = new Set<string>();
      const candidates: TargetCandidate[] = [];
      for (const hit of found.results ?? []) {
        const candidate = targetFromSearchHit(hit, catalog, graph);
        if (!candidate) continue;
        if (startNode && sameNodeRef(startNode, candidate.node)) continue;
        const dedupeKey = `${candidate.node.dataset}\0${candidate.node.key.join('\0')}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        candidates.push(candidate);
      }
      setSearchState({ kind: 'found', query: trimmed, candidates });
    } catch (error) {
      if (abort.signal.aborted) return;
      const message =
        error instanceof RequestError
          ? error.message
          : 'Search didn’t finish. You can try again or enter a dataset and key directly below.';
      setSearchState({ kind: 'failed', query: trimmed, message });
    }
  };

  const handleDirectSubmit = (event: { preventDefault(): void }) => {
    event.preventDefault();
    setDirectError('');
    const info = graph.datasets[directDataset];
    if (!info) {
      setDirectError('Choose a dataset from this catalog.');
      return;
    }
    const parsed = parseDirectKey(directKey, info.keys.length);
    if (!parsed) {
      setDirectError(
        info.keys.length === 1
          ? `Enter a value for ${info.keys[0]}.`
          : `Enter ${info.keys.length} comma-separated values (${info.keys.join(', ')}).`,
      );
      return;
    }
    const node: GraphNodeRefInput = { dataset: directDataset, key: parsed };
    if (startNode && sameNodeRef(startNode, node)) {
      setDirectError('That is the row you started from. Choose a different row.');
      return;
    }
    void runPathSearch({ node, title: formatKey(parsed), datasetTitle: info.title }, maxHops);
  };

  if (!startNode) return null;
  const activeDirect = graph.datasets[directDataset];

  return (
    <section className="section" aria-labelledby="row-path-finder-heading">
      <div className="head">
        <h2 id="row-path-finder-heading">Find how this row connects to another</h2>
        <p className="quiet">Searches up to {maxAllowed} steps through linked records</p>
      </div>
      <form
        className="find-value"
        aria-label="Search for a row to connect to"
        onSubmit={(event) => void handleSearchSubmit(event)}
      >
        <label>
          <span>Search for another row</span>
          <input
            type="search"
            className="pick"
            value={query}
            placeholder="Name, organization, bill, or ID"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label>
          <span>Maximum steps</span>
          <select
            className="pick"
            style={{ width: '12ch' }}
            value={maxHops}
            onChange={(event) => {
              const next = Number(event.target.value);
              setMaxHops(next);
              if (selected) void runPathSearch(selected, next);
            }}
          >
            {hopChoices.map((hops) => (
              <option key={hops} value={hops}>
                Up to {hops}
              </option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          className="main"
          disabled={!query.trim() || searchState.kind === 'searching'}
        >
          {searchState.kind === 'searching' ? 'Searching…' : 'Find rows'}
        </button>
      </form>

      {searchState.kind === 'failed' && (
        <p role="alert" className="note" style={{ marginTop: 12 }}>
          {searchState.message}
        </p>
      )}

      {searchState.kind === 'found' && (
        <div style={{ marginTop: 16 }}>
          {searchState.candidates.length === 0 ? (
            <p role="status" className="quiet">
              We found no row for “{searchState.query}” that a path can lead to. You can also enter
              a dataset and key directly below.
            </p>
          ) : (
            <>
              <p className="small quiet" role="status">
                Choose a row to look for paths up to {maxHops} steps away:
              </p>
              <ul className="web-list path-hits" style={{ marginTop: 8 }}>
                {searchState.candidates.map((candidate) => {
                  const active = Boolean(selected && sameNodeRef(selected.node, candidate.node));
                  return (
                    <li key={`${candidate.node.dataset}:${candidate.node.key.join(',')}`}>
                      <button
                        type="button"
                        className="link"
                        aria-pressed={active}
                        onClick={() => void runPathSearch(candidate, maxHops)}
                      >
                        {candidate.title}
                      </button>{' '}
                      <span className="quiet small">({candidate.datasetTitle})</span>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      )}

      {datasetOptions.length > 0 && (
        <details className="more" style={{ marginTop: 12 }}>
          <summary>Or enter a dataset and key directly</summary>
          <form className="find-value" style={{ marginTop: 12 }} onSubmit={handleDirectSubmit}>
            <label>
              <span>Dataset</span>
              <select
                className="pick"
                value={directDataset}
                onChange={(event) => {
                  setDirectDataset(event.target.value);
                  setDirectError('');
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
              <span>
                {activeDirect && activeDirect.keys.length > 1
                  ? `Keys (${activeDirect.keys.join(', ')})`
                  : `Key (${activeDirect?.keys[0] ?? 'id'})`}
              </span>
              <input
                type="text"
                className="pick"
                value={directKey}
                placeholder={
                  activeDirect && activeDirect.keys.length > 1
                    ? activeDirect.keys.join(', ')
                    : 'Exact key value'
                }
                onChange={(event) => {
                  setDirectKey(event.target.value);
                  setDirectError('');
                }}
              />
            </label>
            <button type="submit" className="main" disabled={!directKey.trim()}>
              Find paths
            </button>
            {directError && <p role="alert">{directError}</p>}
          </form>
        </details>
      )}

      {pathState.kind === 'looking' && (
        <p role="status" className="lead" style={{ marginTop: 24 }}>
          Looking for paths to <b>{pathState.target.title}</b> (up to {pathState.hops} steps)…
        </p>
      )}

      {pathState.kind === 'failed' && (
        <p role="alert" style={{ marginTop: 24 }}>
          {pathState.message}{' '}
          <button
            type="button"
            className="link strong"
            onClick={() => void runPathSearch(pathState.target, pathState.hops)}
          >
            Try again
          </button>
        </p>
      )}

      {pathState.kind === 'found' && (
        <PathAnswer
          catalog={catalog}
          startStop={startStop}
          startTitle={startTitle}
          startDatasetTitle={startDatasetTitle}
          graph={graph}
          target={pathState.target}
          hops={pathState.hops}
          answer={pathState.answer}
          onMoreSteps={
            pathState.hops < maxAllowed
              ? () => {
                  setMaxHops(maxAllowed);
                  void runPathSearch(pathState.target, maxAllowed);
                }
              : undefined
          }
          maxAllowed={maxAllowed}
          onFollowTrail={onFollowTrail}
        />
      )}
    </section>
  );
}

type AnswerProps = Omit<Props, 'startKeys'> & {
  target: TargetCandidate;
  hops: number;
  maxAllowed: number;
  answer: GraphPathAnswer;
  onMoreSteps?: () => void;
};

/** What the search found. A search that stopped early never says that there is no path. */
export function PathAnswer({
  catalog,
  startStop,
  startTitle,
  startDatasetTitle,
  graph,
  target,
  hops,
  maxAllowed,
  answer: { paths, more, unread, filteredWithheld },
  onMoreSteps,
  onFollowTrail,
}: AnswerProps) {
  return (
    <div className="path-results" style={{ marginTop: 24 }}>
      {paths.length === 0 ? (
        <p role="status" className="lead">
          {unread ? (
            <>
              We found no path between this row and <b>{target.title}</b>, but there were too many
              links to check them all. One may still exist.
            </>
          ) : filteredWithheld ? (
            <>
              No path between this row and <b>{target.title}</b> can be shown.
            </>
          ) : (
            <>
              No path found between this row and <b>{target.title}</b> within {count(hops, 'step')}.
            </>
          )}
          {!unread && onMoreSteps && (
            <>
              {' '}
              <button type="button" className="link strong" onClick={onMoreSteps}>
                Try up to {maxAllowed} steps
              </button>
            </>
          )}
        </p>
      ) : (
        <>
          <p role="status" className="lead" style={{ marginBottom: 16 }}>
            Found <b>{count(paths.length, 'path')}</b> to <b>{target.title}</b>. The shortest one
            here has {count(Math.min(...paths.map((entry) => entry.hops.length)), 'step')}.
          </p>
          {paths.map((entry, idx) => {
            const strandNodes = pathToStrandNodes({
              catalog,
              startStop,
              startTitle,
              startDatasetTitle,
              targetTitle: target.title,
              targetNode: target.node,
              path: entry,
              graph,
            });
            const trailStops = pathToTrailStops(catalog, startStop, entry, graph.datasets);
            return (
              <div key={idx} className="path-result">
                <div className="path-strand-wrap">
                  <Strand
                    nodes={strandNodes}
                    label={`Path ${idx + 1}: ${count(entry.hops.length, 'step')} from ${startTitle} to ${target.title}`}
                  />
                </div>
                {trailStops && (
                  <p style={{ marginTop: 8 }}>
                    <button
                      type="button"
                      className="link strong"
                      onClick={() => onFollowTrail(trailStops)}
                    >
                      Open these {count(entry.hops.length, 'step')} in the panes above
                    </button>
                  </p>
                )}
              </div>
            );
          })}
          {unread ? (
            <p className="quiet small" style={{ marginTop: 8 }}>
              There were too many links to check them all, so other paths may exist, even shorter
              ones.
            </p>
          ) : (
            more && (
              <p className="quiet small" style={{ marginTop: 8 }}>
                More paths exist than the {paths.length} shown here.
              </p>
            )
          )}
        </>
      )}
      {Boolean(filteredWithheld) && (
        <p className="quiet small" style={{ marginTop: 12 }}>
          Some paths pass through withheld records and were left out.
        </p>
      )}
      <p className="quiet small" style={{ marginTop: 8 }}>
        Links that the catalog marks as ended or set aside are not followed.
      </p>
    </div>
  );
}
