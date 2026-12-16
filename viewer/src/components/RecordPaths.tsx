import { useEffect, useState } from 'react';
import type { RecordGraph } from '../domain/record-graph';
import { exactObjectField } from '../domain/exact';
import { request } from '../lib/client';
import type { RecordPage } from '../lib/record-navigation';
import {
  followPath,
  MAX_HOPS,
  reverse,
  suggestPaths,
  type Step,
  type Walk,
} from '../lib/graph-traversal';
import { Value } from './Primitives';

type Planner = {
  graph: RecordGraph;
  routes: Step[][];
  walk: Walk;
  version: string;
  signal: AbortSignal;
};
type Matches = Awaited<ReturnType<typeof followPath>> & {
  steps: Step[];
  prefix: RecordPage[];
};

async function plan(start: RecordPage, signal: AbortSignal): Promise<Planner> {
  const [graph, engine] = await Promise.all([
    request<RecordGraph>('/api/record-graph', signal),
    import('../lib/graph-duckdb').then((module) => module.openGraph(signal)),
  ]);
  return { graph, ...engine, routes: await suggestPaths(graph, start, engine.walk), signal };
}

export function RecordPaths({
  start,
  onOpen,
}: {
  start: RecordPage;
  onOpen: (pages: RecordPage[]) => void;
}) {
  const [planner, setPlanner] = useState<Planner>();
  const [error, setError] = useState('');
  // Pin this session to the row that opened it. Navigation unmounts the
  // component, cancels pending reads and releases the worker and its index.
  const [origin] = useState(start);
  useEffect(() => {
    const controller = new AbortController();
    plan(origin, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setPlanner(result);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) {
          controller.abort();
          setError(reason instanceof Error ? reason.message : 'Could not start the path finder.');
        }
      });
    return () => controller.abort();
  }, [origin]);
  if (!planner)
    return <p role="status">{error || 'Loading the catalog index and DuckDB in this browser…'}</p>;
  return (
    <section className="record-paths" aria-label="Record paths">
      <small>
        DuckDB {planner.version} · Suggested paths of 2 to {MAX_HOPS} steps. Follow a path to check
        the records.
      </small>
      {planner.graph.incomplete && (
        <p role="status">Some catalogs were unavailable. Suggestions are incomplete.</p>
      )}
      {planner.routes.length ? (
        <PathChooser planner={planner} start={origin} onOpen={onOpen} />
      ) : (
        <p role="status">No multi-step path is available for this record and release.</p>
      )}
    </section>
  );
}

function PathChooser({
  planner,
  start,
  onOpen,
}: {
  planner: Planner;
  start: RecordPage;
  onOpen: (pages: RecordPage[]) => void;
}) {
  const { graph, routes, walk, signal } = planner;
  const [catalog, setCatalog] = useState('');
  const [dataset, setDataset] = useState<number>();
  const [routeIndex, setRouteIndex] = useState(0);
  const [matches, setMatches] = useState<Matches>();
  const [index, setIndex] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const end = (route: Step[]) => route.at(-1)!.target.node;
  const destinations = [...new Set(routes.map(end))];
  const catalogs = new Map(
    destinations.map((i) => [graph.nodes[i]!.catalogId, graph.nodes[i]!.catalogTitle]),
  );
  const selectedCatalog = catalog || graph.nodes[destinations[0]!]!.catalogId;
  const datasets = destinations.filter((i) => graph.nodes[i]!.catalogId === selectedCatalog);
  const selectedDataset = dataset ?? datasets[0]!;
  const options = routes.filter((route) => end(route) === selectedDataset);
  const selected = options[routeIndex]!;
  const steps = matches?.steps ?? selected;
  const path = matches?.paths[index];

  function reset() {
    setMatches(undefined);
    setIndex(0);
    setError('');
  }
  async function follow(reversePath = false) {
    const sequence = reversePath ? [...steps].reverse().map(reverse) : selected;
    const prefix = reversePath ? path! : [];
    reset();
    setPending(true);
    try {
      const result = await followPath(graph, prefix.at(-1) ?? start, sequence, walk, signal);
      if (!signal.aborted) setMatches({ ...result, steps: sequence, prefix });
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : 'Could not verify this path.');
    } finally {
      if (!signal.aborted) setPending(false);
    }
  }
  return (
    <>
      <label>
        Destination catalog
        <select
          disabled={pending}
          value={selectedCatalog}
          onChange={(e) => {
            reset();
            setCatalog(e.target.value);
            setDataset(undefined);
            setRouteIndex(0);
          }}
        >
          {Array.from(catalogs, ([id, title]) => (
            <option key={id} value={id}>
              {title}
            </option>
          ))}
        </select>
      </label>
      <label>
        Destination dataset
        <select
          disabled={pending}
          value={selectedDataset}
          onChange={(e) => {
            reset();
            setDataset(Number(e.target.value));
            setRouteIndex(0);
          }}
        >
          {datasets.map((i) => (
            <option key={i} value={i}>
              {graph.nodes[i]!.datasetTitle}
            </option>
          ))}
        </select>
      </label>
      <label>
        Suggested route
        <select
          disabled={pending}
          value={routeIndex}
          onChange={(e) => {
            reset();
            setRouteIndex(Number(e.target.value));
          }}
        >
          {options.map((route, i) => (
            <option key={i} value={i}>
              {route.length} steps via{' '}
              {route
                .slice(0, -1)
                .map((s) => graph.nodes[s.target.node]!.datasetTitle)
                .join(' → ')}{' '}
              · {i + 1}
            </option>
          ))}
        </select>
      </label>
      <div role="status">
        {pending
          ? 'Checking records along the path…'
          : error ||
            (matches?.stopped
              ? 'No verified match at step ' + matches.stopped + '.'
              : matches
                ? 'Showing verified path ' + (index + 1) + ' of ' + matches.paths.length + '.'
                : '')}
        {matches?.partial && <p>Results are partial. More paths may exist.</p>}
      </div>
      <strong>
        {matches?.prefix.length ? 'Return path from ' + matches.prefix.at(-1)!.title : start.title}
      </strong>
      <ol>
        {steps.map((step, i) => {
          const node = graph.nodes[step.target.node]!;
          const page = path?.[i];
          return (
            <li key={i}>
              {node.catalogTitle} · {node.datasetTitle}
              <small>
                {step.direction === 'forward' ? 'Forward' : 'Reverse'} ·{' '}
                {step.source.fields.join(', ')} → {step.target.fields.join(', ')}
              </small>
              {page && (
                <div>
                  {step.target.fields.map((field) => (
                    <span key={field}>
                      {field} ={' '}
                      <Value value={exactObjectField(page.records[page.index]!, field)} />{' '}
                    </span>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      <div className="record-path-actions">
        <button disabled={pending} onClick={() => follow()}>
          Follow path
        </button>
        {path && matches && (
          <>
            {matches.paths.length > 1 && (
              <>
                <button disabled={index === 0} onClick={() => setIndex(index - 1)}>
                  Previous path
                </button>
                <button
                  disabled={index + 1 === matches.paths.length}
                  onClick={() => setIndex(index + 1)}
                >
                  Next path
                </button>
              </>
            )}
            {!matches.prefix.length && <button onClick={() => follow(true)}>Reverse path</button>}
            <button onClick={() => onOpen([...matches.prefix, ...path])}>Open record</button>
          </>
        )}
      </div>
      {path && <Value value={path.at(-1)!.records[path.at(-1)!.index]} full />}
    </>
  );
}
