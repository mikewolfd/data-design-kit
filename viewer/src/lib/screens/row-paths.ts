/** Pure helpers turning `/api/graph` multi-step paths into plain-English Strand diagrams and Follow trails. */
import type { Node as StrandNode } from '../../../style-guide/src/components/Strand';
import { isExactNumber } from '../../domain/exact';
import type { GraphNodeRefInput } from '../../domain/types';
import { rowHref, type Stop } from './follow';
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
  const notes = [years, doubt].filter(Boolean).join(', ');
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
