/** Pure helpers turning `/api/graph` multi-step paths into plain-English Strand diagrams and Follow trails. */
import type { Node as StrandNode } from '../../../style-guide/src/components/Strand';
import { isExactNumber } from '../../domain/exact';
import type { GraphNodeRefInput } from '../../domain/types';
import { rowHref, type Stop } from './follow';
import { isSha256 } from './hashes';
import { columnWords } from './names';
import type { RowGraphMetadata } from './row-source';
import { cell, type Row } from './rows';

export type GraphPathNode = {
  dataset: string;
  key: (string | number)[];
  external?: boolean;
  externalCatalog?: string;
};

export type GraphPathHop = {
  edgeId: string;
  direction: 'out' | 'in' | 'both';
  target: GraphPathNode;
  edgeState?: {
    current?: boolean;
    assumedOpen?: boolean;
    asserted?: boolean;
    conflict?: boolean;
    quarantined?: boolean;
  };
  startYear?: number | null;
  endYear?: number | null;
  weight?: number;
};

export type GraphPathEntry = {
  hops: GraphPathHop[];
  score?: number;
};

export type GraphPathAnswer = {
  catalog: string;
  paths: GraphPathEntry[];
  /** More paths were found than were sent. */
  more?: boolean;
  /** The search stopped before it followed every link, so what it didn't find may still be there. */
  unread?: boolean;
  /** Paths left out because they pass through a table the catalog withholds. */
  filteredWithheld?: number;
};

export type SearchRowHit = {
  title?: string;
  snippet?: { text?: string; redacted?: boolean };
  locator?: { catalogId: string; dataset: string; primaryKey?: Row };
};

export type TargetCandidate = {
  node: GraphNodeRefInput;
  title: string;
  datasetTitle: string;
  snippet?: string;
};

const INTEGER_RE = /^-?(?:0|[1-9]\d*)$/;

/** Converts a single primary-key cell value to the string or safe integer expected by `/api/graph`. */
export function keyPartFromValue(value: unknown): string | number | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined;
  if (isExactNumber(value)) {
    const raw = value.$number;
    if (INTEGER_RE.test(raw)) {
      const parsed = Number(raw);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
    return raw.length > 0 ? raw : undefined;
  }
  return undefined;
}

/** Builds a `/api/graph` node reference from a Follow stop and its ordered primary-key columns. */
export function nodeRefFromStop(
  stop: Stop,
  keys: readonly string[],
): GraphNodeRefInput | undefined {
  if (!keys.length) return undefined;
  const parts: (string | number)[] = [];
  for (const column of keys) {
    const part = keyPartFromValue(cell(stop.where, column));
    if (part === undefined) return undefined;
    parts.push(part);
  }
  return { dataset: stop.place.dataset, key: parts };
}

/** Builds a selectable target candidate from a `/api/search` hit scoped to the same catalog. */
export function targetFromSearchHit(
  hit: SearchRowHit,
  catalogId: string,
  graph: RowGraphMetadata,
): TargetCandidate | undefined {
  const locator = hit.locator;
  if (!locator || locator.catalogId !== catalogId || !locator.primaryKey) return undefined;
  const info = graph.datasets[locator.dataset];
  if (!info || !info.keys.length) return undefined;
  const key: (string | number)[] = [];
  for (const column of info.keys) {
    const part = keyPartFromValue(cell(locator.primaryKey, column));
    if (part === undefined) return undefined;
    key.push(part);
  }
  const title = hit.title?.trim() || formatKey(key);
  const snippet = hit.snippet && !hit.snippet.redacted ? hit.snippet.text?.trim() : undefined;
  return {
    node: { dataset: locator.dataset, key },
    title,
    datasetTitle: info.title,
    ...(snippet ? { snippet } : {}),
  };
}

/** Parses direct user-entered key text (comma-separated for composite keys) against a dataset's key arity. */
export function parseDirectKey(
  raw: string,
  expectedParts: number,
): (string | number)[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed || expectedParts <= 0) return undefined;
  if (expectedParts === 1) return [trimmed];
  const parts = trimmed.split(',').map((part) => part.trim());
  if (parts.length !== expectedParts || parts.some((part) => !part)) return undefined;
  return parts;
}

export function formatKey(key: readonly (string | number)[]): string {
  return key.map(String).join(' · ');
}

/** Keep each identifier in one Markdown code span, including literal backticks and line breaks. */
function code(value: string | GraphPathNode['key']): string {
  return '`' + JSON.stringify(value).replaceAll('`', '\\u0060') + '`';
}

function entity(node: GraphPathNode): string {
  const external = node.external
    ? `external catalog ${node.externalCatalog ? code(node.externalCatalog) : 'unknown'}, `
    : '';
  return `${external}${code(node.dataset)} ${code(node.key)}`;
}

/** Only the reported flags are evidence. A missing flag is distinct from false. */
function hopProvenance({ edgeState }: GraphPathHop): string {
  const flag = (value: unknown) => (typeof value === 'boolean' ? String(value) : 'unknown');
  return [
    `asserted=${flag(edgeState?.asserted)}`,
    `current=${flag(edgeState?.current)}`,
    `assumedOpen=${flag(edgeState?.assumedOpen)}`,
    ...(typeof edgeState?.conflict === 'boolean' ? [`conflict=${edgeState.conflict}`] : []),
    ...(typeof edgeState?.quarantined === 'boolean'
      ? [`quarantined=${edgeState.quarantined}`]
      : []),
  ].join(', ');
}

/** Cite the disclosed path, never the whole row, search snippet or worker response. */
export function pathReceipt(
  catalog: string,
  catalogSha256: string | undefined,
  start: GraphNodeRefInput,
  path: GraphPathEntry,
): string {
  const pin = isSha256(catalogSha256) ? '`' + catalogSha256 + '`' : 'unknown';
  return [
    '# How these rows connect',
    '',
    `- Catalog: ${code(catalog)}`,
    `- Catalog snapshot SHA-256: ${pin}`,
    `- Start: ${entity(start)}`,
    '',
    ...path.hops.map(
      (hop, index) =>
        `${index + 1}. ${code(hop.edgeId)} (${hop.direction}) → ${entity(hop.target)} — ${hopProvenance(hop)}`,
    ),
    '',
  ].join('\n');
}

/** Turns a relationship URN or identifier into a plain-English tie label. */
export function humanizeEdgeId(edgeId: string, edges?: Record<string, string>): string {
  const known = edges?.[edgeId]?.trim();
  if (known) return known;
  const tail = edgeId.includes(':') ? edgeId.slice(edgeId.lastIndexOf(':') + 1) : edgeId;
  const words = columnWords(tail).toLowerCase().trim();
  return words || 'linked to';
}

function yearSpan(hop: GraphPathHop): string {
  const from = typeof hop.startYear === 'number' ? hop.startYear : undefined;
  const to = typeof hop.endYear === 'number' ? hop.endYear : undefined;
  if (from !== undefined && to !== undefined) return from === to ? `${from}` : `${from}–${to}`;
  if (from !== undefined) return `from ${from}`;
  if (to !== undefined) return `to ${to}`;
  return '';
}

function tieLabel(hop: GraphPathHop, edges?: Record<string, string>): string {
  const base = humanizeEdgeId(hop.edgeId, edges);
  const years = yearSpan(hop);
  /* `asserted` is false on every link read backwards, so it says nothing about doubt. */
  const doubt = hop.edgeState?.conflict ? 'sources disagree' : '';
  const assumed = hop.edgeState?.assumedOpen === true ? 'no end date given' : '';
  const notes = [years, assumed, doubt].filter(Boolean).join(', ');
  return notes ? `${base} (${notes})` : base;
}

/** Converts a local disclosed graph node into a Follow stop so it can open in the table or side-by-side panes. */
export function stopFromGraphNode(
  catalog: string,
  node: GraphPathNode,
  datasets: RowGraphMetadata['datasets'],
): Stop | undefined {
  if (node.external) return undefined;
  const info = datasets[node.dataset];
  if (!info || info.keys.length !== node.key.length) return undefined;
  const where = Object.fromEntries(info.keys.map((col, idx) => [col, node.key[idx]])) as Row;
  return {
    place: { catalog, dataset: node.dataset },
    where,
  };
}

/** Converts one multi-step `/api/graph` path into Strand diagram nodes. */
export function pathToStrandNodes(options: {
  catalog: string;
  startStop: Stop;
  startTitle: string;
  startDatasetTitle: string;
  targetTitle?: string;
  targetNode?: GraphNodeRefInput;
  path: GraphPathEntry;
  graph: RowGraphMetadata;
}): StrandNode[] {
  const {
    catalog,
    startStop,
    startTitle,
    startDatasetTitle,
    targetTitle,
    targetNode,
    path,
    graph,
  } = options;
  const nodes: StrandNode[] = [
    {
      kind: startDatasetTitle,
      title: startTitle || formatKey(Object.values(startStop.where).map(String)),
      href: rowHref(startStop.place, startStop.where),
      here: true,
    },
  ];
  for (let i = 0; i < path.hops.length; i += 1) {
    const hop = path.hops[i]!;
    const target = hop.target;
    const isLast = i === path.hops.length - 1;
    const matchesTarget =
      isLast &&
      targetNode &&
      !target.external &&
      target.dataset === targetNode.dataset &&
      target.key.length === targetNode.key.length &&
      target.key.every((part, idx) => String(part) === String(targetNode.key[idx]));
    const datasetInfo = !target.external ? graph.datasets[target.dataset] : undefined;
    const stop = stopFromGraphNode(catalog, target, graph.datasets);
    const keyLabel = formatKey(target.key);
    const kind = target.external
      ? target.externalCatalog
        ? `${target.externalCatalog} · ${columnWords(target.dataset)}`
        : columnWords(target.dataset)
      : (datasetInfo?.title ?? columnWords(target.dataset));
    const title = matchesTarget && targetTitle ? targetTitle : keyLabel;
    const says = target.external
      ? 'External record'
      : matchesTarget && targetTitle && targetTitle !== keyLabel
        ? keyLabel
        : undefined;
    nodes.push({
      kind,
      title,
      ...(says ? { says } : {}),
      ...(stop ? { href: rowHref(stop.place, stop.where) } : {}),
      tie: tieLabel(hop, graph.edges),
      ...(target.external ? { stop: true } : {}),
    });
  }
  return nodes;
}

/** Converts a fully local discovered path into Follow panes (`Stop[]`), or `undefined` if any step is external. */
export function pathToTrailStops(
  catalog: string,
  startStop: Stop,
  path: GraphPathEntry,
  datasets: RowGraphMetadata['datasets'],
): Stop[] | undefined {
  if (!path.hops.length) return undefined;
  const stops: Stop[] = [startStop];
  for (const hop of path.hops) {
    const stop = stopFromGraphNode(catalog, hop.target, datasets);
    if (!stop) return undefined;
    stops.push(stop);
  }
  return stops;
}

export function sameNodeRef(a: GraphNodeRefInput, b: GraphNodeRefInput): boolean {
  return (
    a.dataset === b.dataset &&
    a.key.length === b.key.length &&
    a.key.every((part, idx) => String(part) === String(b.key[idx]))
  );
}

export type RankedInsightPath = {
  path: GraphPathEntry;
  weight: number;
  uniqueDatasets: number;
  reason: string;
};

function graphNodeKey(node: {
  dataset: string;
  key: readonly (string | number)[];
  external?: boolean;
}): string {
  return `${node.external ? 'ext' : 'loc'}\0${node.dataset}\0${node.key.map(String).join('\0')}`;
}

function fanoutEdgeKey(srcDataset: string, edgeId: string, dstDataset: string): string {
  return `${srcDataset}\0${edgeId}\0${dstDataset}`;
}

/** Counts empirical edge fan-out per `(sourceDataset, edgeId, targetDataset)` across discovered paths for Adamic–Adar specificity weighting. */
export function buildFanoutTable(
  startDataset: string,
  paths: readonly GraphPathEntry[],
): Map<string, number> {
  const counts = new Map<string, number>();
  const seenStep = new Set<string>();
  for (const entry of paths) {
    let src = startDataset;
    for (const hop of entry.hops) {
      const dst = hop.target.dataset;
      const uniqueEdge = `${src}\0${hop.edgeId}\0${graphNodeKey(hop.target)}`;
      if (!seenStep.has(uniqueEdge)) {
        seenStep.add(uniqueEdge);
        const key = fanoutEdgeKey(src, hop.edgeId, dst);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      src = dst;
    }
  }
  return counts;
}

/**
 * Scores a multi-hop path by graph insight weight:
 * - Rewards bridging distinct datasets and penalizes sibling echoes returning to the starting dataset.
 * - Applies Adamic–Adar inverse-log fan-out specificity so rare cross-entity bridges outrank high-degree hub noise.
 * - Incorporates edge/path weights, cross-catalog links, historical date spans, and conflict signals.
 */
export function scoreInsightPath(
  startDataset: string,
  path: GraphPathEntry,
  fanout: ReadonlyMap<string, number>,
): { weight: number; uniqueDatasets: number; reason: string } {
  if (!path.hops.length) return { weight: 0, uniqueDatasets: 1, reason: '' };
  const datasets = [startDataset, ...path.hops.map((hop) => hop.target.dataset)];
  const uniqueDatasets = new Set(datasets).size;
  const endDataset = path.hops.at(-1)!.target.dataset;
  const isEcho = endDataset === startDataset;
  const echoFactor = isEcho ? 0.35 : 1.0;
  const repeatRatio = uniqueDatasets / datasets.length;
  const crossBonus = 1.0 + 0.65 * (uniqueDatasets - 1);

  const edgeWeights = path.hops
    .map((hop) => hop.weight)
    .filter((w): w is number => typeof w === 'number' && Number.isFinite(w) && w > 0);
  const edgeGeo = edgeWeights.length
    ? Math.pow(
        edgeWeights.reduce((acc, w) => acc * w, 1),
        1 / edgeWeights.length,
      )
    : 1.0;
  const pathScore =
    typeof path.score === 'number' && Number.isFinite(path.score) && path.score > 0
      ? Math.sqrt(path.score)
      : 1.0;

  let specProduct = 1.0;
  let minFanout = Number.POSITIVE_INFINITY;
  let src = startDataset;
  for (const hop of path.hops) {
    const f = fanout.get(fanoutEdgeKey(src, hop.edgeId, hop.target.dataset)) ?? 1;
    if (f < minFanout) minFanout = f;
    specProduct *= 1 / Math.log2(2 + f);
    src = hop.target.dataset;
  }
  const specificity = Math.pow(specProduct, 1 / path.hops.length);

  const hasConflict = path.hops.some((hop) => Boolean(hop.edgeState?.conflict));
  const hasExternal = path.hops.some((hop) => Boolean(hop.target.external));
  const hasTimeSpan = path.hops.some(
    (hop) => typeof hop.startYear === 'number' && hop.startYear > 0,
  );
  let signalBonus = 1.0;
  if (hasConflict) signalBonus += 0.35;
  if (hasExternal) signalBonus += 0.25;
  if (hasTimeSpan) signalBonus += 0.15;

  const depthFactor = 1.0 + 0.2 * Math.min(path.hops.length - 1, 5);
  const weight =
    echoFactor *
    repeatRatio *
    crossBonus *
    edgeGeo *
    pathScore *
    specificity *
    signalBonus *
    depthFactor;

  const tags: string[] = [];
  if (uniqueDatasets >= 3) tags.push(`goes through ${uniqueDatasets} datasets`);
  else if (!isEcho) tags.push('reaches another dataset');
  else tags.push('back to the same dataset');
  if (hasExternal) tags.push('reaches another catalog');
  if (hasConflict) tags.push('sources disagree');
  if (hasTimeSpan) tags.push('dated link');
  else if (!isEcho && minFanout <= 2 && path.hops.length >= 2)
    tags.push('uncommon among the paths checked');

  return {
    weight: Math.round(weight * 1000) / 1000,
    uniqueDatasets,
    reason: tags.join(' · '),
  };
}

/** Stitches wave extensions onto a frontier path while enforcing simple cycle-free paths within `maxHops`. */
export function stitchWavePaths(
  startNode: GraphNodeRefInput,
  prefix: GraphPathEntry,
  extensions: readonly GraphPathEntry[],
  maxHops: number,
): GraphPathEntry[] {
  const visited = new Set<string>([
    graphNodeKey({ dataset: startNode.dataset, key: startNode.key, external: false }),
    ...prefix.hops.map((hop) => graphNodeKey(hop.target)),
  ]);
  const out: GraphPathEntry[] = [];
  for (const ext of extensions) {
    if (!ext.hops.length || prefix.hops.length + ext.hops.length > maxHops) continue;
    const localVisited = new Set(visited);
    let cyclic = false;
    for (const hop of ext.hops) {
      const k = graphNodeKey(hop.target);
      if (localVisited.has(k)) {
        cyclic = true;
        break;
      }
      localVisited.add(k);
    }
    if (cyclic) continue;
    const combinedScore =
      typeof prefix.score === 'number' &&
      Number.isFinite(prefix.score) &&
      typeof ext.score === 'number' &&
      Number.isFinite(ext.score)
        ? prefix.score * ext.score
        : (prefix.score ?? ext.score);
    out.push({
      hops: [...prefix.hops, ...ext.hops],
      ...(combinedScore !== undefined ? { score: combinedScore } : {}),
    });
  }
  return out;
}

/** Picks the top non-external, non-echo, distinct-dataset frontiers of length `targetHopLen` to expand deeper. */
export function pickExpansionFrontiers(
  startDataset: string,
  paths: readonly GraphPathEntry[],
  fanout: ReadonlyMap<string, number>,
  seenDatasets: ReadonlySet<string>,
  maxCount: number,
  targetHopLen: number,
): GraphPathEntry[] {
  const candidates = paths
    .filter((entry) => {
      if (entry.hops.length !== targetHopLen) return false;
      const tail = entry.hops.at(-1)!.target;
      return !tail.external && !seenDatasets.has(tail.dataset);
    })
    .map((entry) => ({ entry, score: scoreInsightPath(startDataset, entry, fanout).weight }))
    .sort((a, b) => b.score - a.score);
  const picked: GraphPathEntry[] = [];
  const chosenDatasets = new Set<string>();
  for (const { entry } of candidates) {
    const ds = entry.hops.at(-1)!.target.dataset;
    if (chosenDatasets.has(ds)) continue;
    chosenDatasets.add(ds);
    picked.push(entry);
    if (picked.length >= maxCount) break;
  }
  return picked;
}

/** Single links are already in the panes above, so the list needs at least one path of two or more steps. */
export function worthShowing(paths: RankedInsightPath[]): RankedInsightPath[] {
  return paths.some(({ path }) => path.hops.length > 1) ? paths : [];
}

/** Selects top diverse multi-hop paths ranked by graph insight weight (suppressing duplicate destinations and redundant prefixes). */
export function selectDiverseInsightPaths(
  startDataset: string,
  paths: readonly GraphPathEntry[],
  fanout: ReadonlyMap<string, number>,
  limit = 5,
): RankedInsightPath[] {
  const deduped = new Map<
    string,
    { path: GraphPathEntry; info: ReturnType<typeof scoreInsightPath>; seq: string[] }
  >();
  for (const path of paths) {
    if (!path.hops.length) continue;
    const seq = path.hops.map((hop) => graphNodeKey(hop.target));
    const endKey = seq.at(-1)!;
    const info = scoreInsightPath(startDataset, path, fanout);
    const prev = deduped.get(endKey);
    if (!prev || info.weight > prev.info.weight) {
      deduped.set(endKey, { path, info, seq });
    }
  }
  const pool = [...deduped.values()];
  const selected: {
    path: GraphPathEntry;
    info: ReturnType<typeof scoreInsightPath>;
    seq: string[];
  }[] = [];
  const usedEndDatasets = new Map<string, number>();

  while (selected.length < limit && pool.length > 0) {
    let bestIdx = 0;
    let bestEffective = -1;
    for (let i = 0; i < pool.length; i += 1) {
      const item = pool[i]!;
      const endDs = item.path.hops.at(-1)!.target.dataset;
      const dsRepeats = usedEndDatasets.get(endDs) ?? 0;
      const isPrefixOfSelected = selected.some(
        (chosen) =>
          chosen.seq.length > item.seq.length &&
          item.seq.every((nodeKey, idx) => chosen.seq[idx] === nodeKey),
      );
      const effective =
        item.info.weight * Math.pow(0.55, dsRepeats) * (isPrefixOfSelected ? 0.35 : 1.0);
      if (effective > bestEffective) {
        bestEffective = effective;
        bestIdx = i;
      }
    }
    const [winner] = pool.splice(bestIdx, 1);
    if (!winner) break;
    selected.push(winner);
    const endDs = winner.path.hops.at(-1)!.target.dataset;
    usedEndDatasets.set(endDs, (usedEndDatasets.get(endDs) ?? 0) + 1);
  }

  return selected.map(({ path, info }) => ({
    path,
    weight: info.weight,
    uniqueDatasets: info.uniqueDatasets,
    reason: info.reason,
  }));
}
