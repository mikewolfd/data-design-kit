import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Copy } from '../../../style-guide/src/components/Copy';
import { Strand } from '../../../style-guide/src/components/Strand';
import type { GraphNodeRefInput } from '../../domain/types';
import { request, RequestError } from '../../lib/client';
import type { Stop } from '../../lib/screens/follow';
import { count } from '../../lib/screens/names';
import {
  buildFanoutTable,
  formatKey,
  nodeRefFromStop,
  parseDirectKey,
  pathReceipt,
  pathToStrandNodes,
  pathToTrailStops,
  pickExpansionFrontiers,
  sameNodeRef,
  selectDiverseInsightPaths,
  stitchWavePaths,
  targetFromSearchHit,
  worthShowing,
  type GraphPathAnswer,
  type GraphPathEntry,
  type RankedInsightPath,
  type SearchRowHit,
  type TargetCandidate,
} from '../../lib/screens/row-paths';
import type { RowGraphMetadata } from '../../lib/screens/row-source';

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

type AutoInsightState =
  | { kind: 'loading'; paths: RankedInsightPath[]; deeper: boolean }
  | {
      kind: 'ready';
      paths: RankedInsightPath[];
      totalExplored: number;
      unread: boolean;
      filteredWithheld: number;
    }
  | { kind: 'failed'; message: string };

/**
 * Auto-populates the highest-insight multi-step connections (ranked by cross-dataset reach,
 * edge weights, and inverse-log fan-out specificity up to 6 hops), and also lets readers find
 * shortest paths (up to 6 hops via bidirectional search) to any chosen row in the catalog.
 */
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
  const startNodeKey = startNode ? `${startNode.dataset}\0${startNode.key.join('\0')}` : '';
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
  const [autoState, setAutoState] = useState<AutoInsightState>({
    kind: 'loading',
    paths: [],
    deeper: false,
  });
  const [autoTurn, setAutoTurn] = useState(0);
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

  const requestPaths = useCallback(
    (
      signal: AbortSignal,
      options: {
        start: GraphNodeRefInput;
        target?: GraphNodeRefInput;
        maxHops: number;
        minHops?: number;
        limit: number;
      },
    ) =>
      request<GraphPathAnswer>(
        '/api/graph',
        signal,
        { catalogId: catalog, action: 'paths', direction: 'both', ...options },
        graph.catalogSha256 ? { 'x-ddk-catalog-sha256': graph.catalogSha256 } : undefined,
      ),
    [catalog, graph.catalogSha256],
  );

  // Auto-populate notable multi-step connections ranked by graph insight weight (progressive waves up to maxHops).
  useEffect(() => {
    if (!startNode) return;
    const abort = new AbortController();
    setAutoState({ kind: 'loading', paths: [], deeper: false });
    void (async () => {
      const fetchWave = (node: GraphNodeRefInput, limit: number, minHops = 1) =>
        requestPaths(abort.signal, { start: node, maxHops: 2, minHops, limit });
      try {
        // Single links are already in the panes above, and would fill all 25 places.
        const w1 = await fetchWave(startNode, 25, 2);
        if (abort.signal.aborted) return;
        const allPaths: GraphPathEntry[] = [...(w1.paths ?? [])];
        let filteredWithheld = w1.filteredWithheld ?? 0;
        let unread = Boolean(w1.unread);
        const rankNow = () => {
          const fanout = buildFanoutTable(startNode.dataset, allPaths);
          return {
            fanout,
            ranked: worthShowing(selectDiverseInsightPaths(startNode.dataset, allPaths, fanout, 5)),
          };
        };

        const wave1 = rankNow();
        if (maxHops <= 2 || !allPaths.length) {
          setAutoState({
            kind: 'ready',
            paths: wave1.ranked,
            totalExplored: allPaths.length,
            unread,
            filteredWithheld,
          });
          return;
        }

        const seenDatasets = new Set<string>([startNode.dataset]);
        const wave2Frontiers = pickExpansionFrontiers(
          startNode.dataset,
          allPaths,
          wave1.fanout,
          seenDatasets,
          2,
          2,
        );
        if (!wave2Frontiers.length) {
          setAutoState({
            kind: 'ready',
            paths: wave1.ranked,
            totalExplored: allPaths.length,
            unread,
            filteredWithheld,
          });
          return;
        }

        // Show Wave 1 insights immediately while extending deeper frontiers in parallel.
        setAutoState({ kind: 'loading', paths: wave1.ranked, deeper: true });
        for (const fp of wave2Frontiers) seenDatasets.add(fp.hops.at(-1)!.target.dataset);

        const wave2Answers = await Promise.all(
          wave2Frontiers.map(async (fp) => {
            const tail = fp.hops.at(-1)!.target;
            try {
              const ans = await fetchWave({ dataset: tail.dataset, key: tail.key }, 15);
              return { fp, ans };
            } catch {
              return { fp, ans: undefined };
            }
          }),
        );
        if (abort.signal.aborted) return;

        const wave2Merged: GraphPathEntry[] = [];
        for (const { fp, ans } of wave2Answers) {
          if (!ans) {
            unread = true;
            continue;
          }
          if (ans.unread) unread = true;
          filteredWithheld += ans.filteredWithheld ?? 0;
          const stitched = stitchWavePaths(startNode, fp, ans.paths ?? [], maxHops);
          wave2Merged.push(...stitched);
          allPaths.push(...stitched);
        }

        const wave2 = rankNow();
        if (maxHops >= 5 && wave2Merged.length > 0) {
          const wave3Frontiers = pickExpansionFrontiers(
            startNode.dataset,
            wave2Merged,
            wave2.fanout,
            seenDatasets,
            1,
            4,
          );
          if (wave3Frontiers.length > 0) {
            setAutoState({ kind: 'loading', paths: wave2.ranked, deeper: true });
            const fp = wave3Frontiers[0]!;
            const tail = fp.hops.at(-1)!.target;
            const ans3 = await fetchWave({ dataset: tail.dataset, key: tail.key }, 12).catch(
              () => undefined,
            );
            if (abort.signal.aborted) return;
            if (!ans3) {
              unread = true;
            } else {
              if (ans3.unread) unread = true;
              filteredWithheld += ans3.filteredWithheld ?? 0;
              allPaths.push(...stitchWavePaths(startNode, fp, ans3.paths ?? [], maxHops));
            }
          }
        }

        const final = rankNow();
        setAutoState({
          kind: 'ready',
          paths: final.ranked,
          totalExplored: allPaths.length,
          unread,
          filteredWithheld,
        });
      } catch (error) {
        if (abort.signal.aborted) return;
        const message =
          error instanceof RequestError && error.code === 'catalog_mismatch'
            ? 'This data has changed since its links were last read, so connections can’t be checked until they are read again.'
            : 'We couldn’t load notable connections just now.';
        setAutoState({ kind: 'failed', message });
      }
    })();
    return () => abort.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestPaths, startNodeKey, maxHops, autoTurn]);

  const runPathSearch = useCallback(
    async (target: TargetCandidate, hops: number) => {
      if (!startNode) return;
      pathAbort.current?.abort();
      const abort = new AbortController();
      pathAbort.current = abort;
      setSelected(target);
      setPathState({ kind: 'looking', target, hops });
      try {
        const answer = await requestPaths(abort.signal, {
          start: startNode,
          target: target.node,
          maxHops: hops,
          limit: 5,
        });
        if (abort.signal.aborted) return;
        setPathState({ kind: 'found', target, hops, answer });
      } catch (error) {
        if (abort.signal.aborted) return;
        const message =
          error instanceof RequestError && error.code === 'catalog_mismatch'
            ? 'This data has changed since its links were last read, so paths can’t be checked until they are read again.'
            : 'We couldn’t check for paths just now. A connection may still exist.';
        setPathState({ kind: 'failed', target, hops, message });
      }
    },
    [requestPaths, startNode],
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
  const context = {
    catalog,
    startNode,
    startStop,
    startTitle,
    startDatasetTitle,
    graph,
    onFollowTrail,
  };

  return (
    <section className="section" aria-labelledby="row-path-finder-heading">
      <div className="head">
        <h2 id="row-path-finder-heading">Find how this row connects to another</h2>
        <p className="quiet">Searches up to {maxAllowed} steps through linked rows</p>
      </div>
      <form
        className="find-value"
        aria-label="Search for a row to connect to"
        onSubmit={(event) => void handleSearchSubmit(event)}
      >
        <label>
          <span>Connect to a specific row</span>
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
                    : 'Exact value'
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

      {pathState.kind !== 'idle' ? (
        <div style={{ marginTop: 24 }}>
          <p style={{ marginBottom: 12 }}>
            <button
              type="button"
              className="link small"
              onClick={() => {
                pathAbort.current?.abort();
                setSelected(undefined);
                setPathState({ kind: 'idle' });
              }}
            >
              Clear this search
            </button>
          </p>

          {pathState.kind === 'looking' && (
            <p role="status" className="lead">
              Looking for paths to <b>{pathState.target.title}</b> (up to {pathState.hops} steps)…
            </p>
          )}

          {pathState.kind === 'failed' && (
            <p role="alert">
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
              {...context}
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
            />
          )}
        </div>
      ) : (
        <div className="path-results" style={{ marginTop: 24 }}>
          {autoState.kind === 'loading' && autoState.paths.length === 0 && (
            <p role="status" className="quiet">
              Finding notable multi-step connections from this row…
            </p>
          )}

          {autoState.kind === 'failed' && (
            <p role="alert">
              {autoState.message}{' '}
              <button
                type="button"
                className="link strong"
                onClick={() => setAutoTurn((n) => n + 1)}
              >
                Try again
              </button>
            </p>
          )}

          {autoState.kind !== 'failed' && autoState.paths.length > 0 && (
            <>
              <h3>Notable connections</h3>
              <p className="quiet">
                Paths that reach other datasets through less common links come first.
              </p>
              <p role="status" className="small quiet" style={{ marginBottom: 16 }}>
                {autoState.kind === 'loading'
                  ? `Showing ${count(autoState.paths.length, 'connection')} so far. Looking further, up to ${maxHops} steps…`
                  : `${count(autoState.paths.length, 'connection')}, from ${count(autoState.totalExplored, 'path')} checked.`}
              </p>
              {autoState.paths.map(({ path, reason }, idx) => (
                <PathResult
                  key={idx}
                  {...context}
                  path={path}
                  reason={reason}
                  label={`Notable connection ${idx + 1}: ${count(path.hops.length, 'step')}`}
                />
              ))}
              {autoState.kind === 'ready' && autoState.unread && (
                <p className="quiet small" style={{ marginTop: 8 }}>
                  There were too many links to check them all, so other notable connections may
                  exist.
                </p>
              )}
              {autoState.kind === 'ready' && autoState.filteredWithheld > 0 && (
                <p className="quiet small" style={{ marginTop: 12 }}>
                  Some paths go through rows the publisher keeps private, so they were left out.
                </p>
              )}
              <p className="quiet small" style={{ marginTop: 8 }}>
                Links that the catalog marks as ended or set aside are not followed.
              </p>
            </>
          )}
        </div>
      )}
    </section>
  );
}

const steps = (hops: number) => (hops === 1 ? 'this step' : `these ${count(hops, 'step')}`);

type PathContext = Omit<Props, 'startKeys'> & { startNode: GraphNodeRefInput };

/** Both views use the same links, key order, external stops and cautions. */
function PathResult({
  path,
  label,
  target,
  reason,
  startNode,
  onFollowTrail,
  ...context
}: PathContext & {
  path: GraphPathEntry;
  label: string;
  target?: TargetCandidate;
  reason?: string;
}) {
  const id = useId();
  const [table, setTable] = useState(false);
  const { catalog, startStop, graph } = context;
  const nodes = pathToStrandNodes({
    ...context,
    path,
    targetTitle: target?.title,
    targetNode: target?.node,
  });
  const trail = pathToTrailStops(catalog, startStop, path, graph.datasets);
  const receipt = pathReceipt(catalog, graph.catalogSha256, startNode, path);
  return (
    <div className="path-result" role="group" aria-label={label}>
      <div className="path-meta small quiet">
        <b>{count(path.hops.length, 'step')}</b>
        {reason && <span>{reason}</span>}
        <button
          type="button"
          className="link strong"
          aria-controls={id}
          onClick={() => setTable(!table)}
        >
          {table ? 'Show as step list' : 'Show as table'}
        </button>
      </div>
      <div id={id} className="path-strand-wrap">
        {table ? (
          <table className="table path-table">
            <caption className="sr">{label}</caption>
            <thead>
              <tr>
                <th scope="col">Step</th>
                <th scope="col">Record</th>
                <th scope="col">Link</th>
              </tr>
            </thead>
            <tbody>
              {nodes.map((node, index) => (
                <tr key={index}>
                  <th scope="row">{index || 'Start'}</th>
                  <td>
                    <div className="small quiet">{node.kind}</div>
                    {node.href ? <a href={node.href}>{node.title}</a> : <b>{node.title}</b>}
                    {node.says && <div className="small quiet">{node.says}</div>}
                  </td>
                  <td>{node.tie ?? 'Starting row'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Strand nodes={nodes} label={label} />
        )}
      </div>
      <div className="actions">
        {trail && (
          <button type="button" className="link strong" onClick={() => onFollowTrail(trail)}>
            Open {steps(path.hops.length)} in the panes above
          </button>
        )}
        <Copy
          key={receipt}
          text={receipt}
          label="Copy these steps as text"
          fallbackLabel="These steps as text"
        />
      </div>
    </div>
  );
}

type AnswerProps = PathContext & {
  target: TargetCandidate;
  hops: number;
  maxAllowed: number;
  answer: GraphPathAnswer;
  onMoreSteps?: () => void;
};

/** What the search found. A search that stopped early never says that there is no path. */
export function PathAnswer({
  target,
  hops,
  maxAllowed,
  answer: { paths, more, unread, filteredWithheld },
  onMoreSteps,
  ...context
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
            Found <b>{count(paths.length, 'path')}</b> to <b>{target.title}</b>.{' '}
            {paths.length === 1 ? 'It has' : 'The shortest one here has'}{' '}
            {count(Math.min(...paths.map((entry) => entry.hops.length)), 'step')}.
          </p>
          {paths.map((path, idx) => (
            <PathResult
              key={idx}
              {...context}
              path={path}
              target={target}
              label={`Path ${idx + 1}: ${count(path.hops.length, 'step')} from ${context.startTitle} to ${target.title}`}
            />
          ))}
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
          Some paths go through rows the publisher keeps private, so they were left out.
        </p>
      )}
      <p className="quiet small" style={{ marginTop: 8 }}>
        Links that the catalog marks as ended or set aside are not followed.
      </p>
    </div>
  );
}
