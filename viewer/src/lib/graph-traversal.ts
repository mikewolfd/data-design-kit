import { exactObjectField } from '../domain/exact';
import { matchesWhenDiscriminator, whenClauses } from '../domain/row-actions';
import type { GraphEdge, RecordGraph } from '../domain/record-graph';
import type { RecordLink } from '../domain/types';
import { available, linkKey, lookup, type RecordPage } from './record-navigation';

export const MAX_HOPS = 6;
const MAX_LOOKUPS = 20;
const MAX_FRONTIER = 25;
const MAX_ALTERNATIVES = 8;
type Arc = [number, number];
export type Walk = (arcs: Arc[], start: number, depth: number) => Promise<number[][]>;
export type Step = GraphEdge & { direction: RecordLink['direction'] };

// The only SQL inputs are bounded local array indices. Catalog strings,
// record identifiers and key values never enter the SQL text. Limit alternate
// routes per destination at *each* depth, before expanding the next layer.
export function pathSQL(arcs: Arc[], start: number, depth: number) {
  function ordinal(n: number) {
    if (!Number.isSafeInteger(n) || n < 0 || n > 2147483647)
      throw new Error('Invalid graph index.');
    return n;
  }
  if (!arcs.length || ordinal(depth) < 1 || depth > MAX_HOPS)
    throw new Error('Invalid path length.');
  const values = arcs.map(
    ([from, to], i) => '(' + ordinal(from) + ',' + ordinal(to) + ',' + i + ')',
  );
  return `WITH RECURSIVE arcs(src,dst,edge) AS (VALUES ${values.join(',')}),
    walk(node,seen,steps,depth) AS (
      SELECT ${ordinal(start)}, [${start}], []::INTEGER[], 0
      UNION ALL
      SELECT a.dst, list_append(w.seen,a.dst), list_append(w.steps,a.edge), w.depth+1
      FROM walk w JOIN arcs a ON a.src=w.node
      WHERE w.depth < ${depth} AND NOT list_contains(w.seen,a.dst)
      QUALIFY row_number() OVER (PARTITION BY a.dst ORDER BY w.steps,a.edge) <= ${MAX_ALTERNATIVES}
    )
    SELECT array_to_string(steps, ',') AS route FROM walk WHERE depth>0 ORDER BY depth,steps`;
}

export function reverse(step: Step): Step {
  return {
    ...step,
    source: step.target,
    target: step.source,
    direction: step.direction === 'forward' ? 'reverse' : 'forward',
  };
}

function linkFor(graph: RecordGraph, step: Step): RecordLink {
  const target = graph.nodes[step.target.node]!;
  return {
    direction: step.direction,
    relationshipId: step.id,
    ...(step.origin ? { origin: step.origin } : {}),
    ...(step.concept ? { concept: step.concept } : {}),
    targetCatalogId: target.catalogId,
    targetCatalogSha256: target.catalogSha256,
    catalogTitle: target.catalogTitle,
    datasetTitle: target.datasetTitle,
    binding: target.binding,
    sourceFields: step.source.fields,
    targetFields: step.target.fields,
    when: step.source.when,
  };
}

function usable(page: RecordPage, link: RecordLink, nulls: string) {
  const row = page.records[page.index]!;
  return (
    available(row, link) &&
    (nulls === 'match' || link.sourceFields.every((k) => exactObjectField(row, k) !== null))
  );
}

function matches(graph: RecordGraph, page: RecordPage, index: number) {
  const node = graph.nodes[index]!;
  const b = page.binding;
  return (
    node.catalogId === page.catalogId &&
    node.catalogSha256 === page.catalogSha256 &&
    node.binding.datasetId === b.datasetId &&
    node.binding.versionId === b.versionId &&
    node.binding.representationId === b.representationId &&
    node.binding.releaseId === b.releaseId
  );
}

export async function suggestPaths(graph: RecordGraph, start: RecordPage, walk: Walk) {
  const seed = graph.nodes.findIndex((_, i) => matches(graph, start, i));
  if (seed < 0) return [];
  const steps = graph.edges
    .flatMap((edge) => {
      const step: Step = { ...edge, direction: 'forward' };
      return [step, reverse(step)];
    })
    .filter((step) => step.source.node !== seed || usable(start, linkFor(graph, step), step.nulls));
  const routes = await walk(
    steps.map((step) => [step.source.node, step.target.node]),
    seed,
    MAX_HOPS,
  );
  return routes
    .filter((route) => route.length > 1)
    .map((route) => route.map((i) => steps[i]!))
    .filter((path) =>
      path.every((step, i) => {
        const arrival = whenClauses(path[i - 1]?.target.when);
        return whenClauses(step.source.when).every((clause) =>
          arrival.every(
            ({ field, equals }) =>
              field !== clause.field || matchesWhenDiscriminator({ [field]: equals }, clause),
          ),
        );
      }),
    );
}

export async function followPath(
  graph: RecordGraph,
  start: RecordPage,
  steps: Step[],
  walk: Walk,
  signal: AbortSignal,
  read = lookup,
) {
  if (!steps.length || steps.length > MAX_HOPS) throw new Error('Invalid path length.');
  const pages = [start];
  const arcs: Arc[] = [];
  const routeCounts = [1];
  let frontier = [0];
  let partial = false;
  let remaining = MAX_LOOKUPS;
  for (const [i, step] of steps.entries()) {
    const link = linkFor(graph, step);
    const byKey = new Map<string, number[]>();
    const next: number[] = [];
    for (const from of frontier) {
      signal.throwIfAborted();
      const page = pages[from]!;
      if (!matches(graph, page, step.source.node))
        throw new Error('The selected record has changed. Reopen the path.');
      if (!usable(page, link, step.nulls)) {
        // A missing column or a rejected null does not prove that no match exists.
        if (
          whenClauses(link.when).some(
            ({ field }) => exactObjectField(page.records[page.index]!, field) === undefined,
          ) ||
          link.sourceFields.some((field) => {
            const value = exactObjectField(page.records[page.index]!, field);
            return value === undefined || (step.nulls === 'reject' && value === null);
          })
        )
          partial = true;
        continue;
      }
      // Scope each key cache to a single relationship, direction and revision.
      const key = JSON.stringify(linkKey(page.records[page.index]!, link));
      let targets = byKey.get(key);
      if (!targets) {
        if (remaining <= steps.length - i - 1 || next.length >= MAX_FRONTIER) {
          partial = true;
          continue;
        }
        remaining--;
        const result = await read(page, link, signal);
        targets = [];
        byKey.set(key, targets);
        if (!result) continue;
        partial ||= !!result.more;
        for (let index = 0; index < result.records.length; index++) {
          if (next.length >= MAX_FRONTIER) {
            partial = true;
            break;
          }
          const id = pages.push({ ...result, index }) - 1;
          targets.push(id);
          next.push(id);
        }
      }
      for (const to of targets) {
        arcs.push([from, to]);
        routeCounts[to] = (routeCounts[to] ?? 0) + routeCounts[from]!;
        if (routeCounts[to] > MAX_ALTERNATIVES) partial = true;
      }
    }
    if (!next.length) return { paths: [], partial, stopped: i + 1 };
    frontier = next;
  }
  // Walk only actual record matches. Distinct records can share a key or lead
  // to the same destination. Preserve the intermediate rows of each path.
  const routes = await walk(arcs, 0, steps.length);
  const paths = routes
    .filter((route) => route.length === steps.length)
    .map((route) => route.map((i) => pages[arcs[i]![1]]!));
  return { paths, partial, stopped: undefined };
}
