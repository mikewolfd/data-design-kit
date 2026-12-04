import { exactObjectEntries, isExactNumber, isObject } from '../domain/exact';
import { READ_PRESET_BYTES, READ_PRESET_VALUE_BYTES } from '../domain/read-limits';
import type {
  CatalogConcept,
  CatalogDataset,
  CatalogField,
  CatalogRecipe,
  CatalogRelationship,
  CatalogSnapshot,
} from '../domain/types';
import { datasetIntroduction, datasetRecordAccess } from './content';
import { titleOf } from './display';
import { getSnapshotIndex } from './snapshot-index';

export const LAYER_ORDER = ['original', 'source', 'extracted', 'linked', 'answers'] as const;
export type LayerId = (typeof LAYER_ORDER)[number];

export type LayerMeta = {
  id: LayerId;
  code: 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
  shortLabel: string;
  title: string;
  rule: string;
  summary: string;
};

export const LAYER_META: Record<LayerId, LayerMeta> = {
  original: {
    id: 'original',
    code: 'L0',
    shortLabel: 'L0 Original',
    title: 'Original files & receipts',
    rule: 'Capture receipts & stored bytes',
    summary:
      'Append-only capture/acquisition receipts, content-addressed original bytes, and custody state.',
  },
  source: {
    id: 'source',
    code: 'L1',
    shortLabel: 'L1 Source',
    title: 'Normalized publisher tables',
    rule: '1:1 publisher feeds & codebooks',
    summary: 'One table per publisher record type, preserving native keys, codes, and grain.',
  },
  extracted: {
    id: 'extracted',
    code: 'L2',
    shortLabel: 'L2 Extracted',
    title: 'Segmented & extracted artifacts',
    rule: 'Readings, sections & parsed text',
    summary:
      'Single-source structural segmentation, OCR/Docling readings, statutory chunks, and parsed citations.',
  },
  linked: {
    id: 'linked',
    code: 'L3',
    shortLabel: 'L3 Linked',
    title: 'Canonical entities & graph',
    rule: 'Cross-source entity resolution',
    summary:
      'Meetings, witnesses, people, organizations, and rulemakings resolved across publishers with human overrides.',
  },
  answers: {
    id: 'answers',
    code: 'L4',
    shortLabel: 'L4 Answers',
    title: 'Answers, analytics & summaries',
    rule: 'SQL views, audits & model briefs',
    summary:
      'Consumer-aligned views, parameterized SQL recipes, completeness audits, and grounded model syntheses.',
  },
};

export function isLayerId(value: string | null | undefined): value is LayerId {
  return Boolean(value && (LAYER_ORDER as readonly string[]).includes(value));
}

export function normalizeDatasetRef(ref: string): string {
  return ref.startsWith('/') ? ref.slice(1) : ref;
}

function formatFieldPath(path: { field?: string; each?: boolean }[]): string {
  return path
    .map((step, index) => {
      if ('each' in step && step.each) return '[]';
      const name = step.field ?? '';
      return index === 0 ? name : `.${name}`;
    })
    .join('');
}

function formatKeyTuple(paths: { field?: string; each?: boolean }[][]): string {
  const parts = paths.map(formatFieldPath);
  return parts.length > 1 ? `(${parts.join(', ')})` : (parts[0] ?? '');
}

function compactTypeLabel(prop: CatalogField): string {
  const phys = typeof prop.physicalType === 'string' ? prop.physicalType.toUpperCase() : '';
  const log = typeof prop.logicalType === 'string' ? prop.logicalType.toLowerCase() : '';
  if (phys.startsWith('STRUCT') && phys.endsWith('[]')) return 'struct[]';
  if (phys.endsWith('[]') || log === 'array') return 'array';
  if (phys === 'BIGINT') return 'int64';
  if (phys === 'INTEGER' || phys === 'SMALLINT') return 'int32';
  if (phys.startsWith('DECIMAL') || phys === 'DOUBLE') return 'num';
  if (phys === 'BOOLEAN' || log === 'boolean') return 'bool';
  if (phys === 'DATE' || log === 'date') return 'date';
  if (phys.includes('TIMESTAMP') || log === 'timestamp') return 'ts';
  if (phys === 'JSON' || log === 'object') return 'json';
  if (log === 'integer') return 'int';
  if (log === 'number') return 'num';
  return 'str';
}

export function formatSampleValue(val: unknown, maxLen = 28): string {
  if (val === null || val === undefined) return 'null';
  let text: string;
  if (typeof val === 'string') {
    if (/^[0-9a-f]{64}$/i.test(val)) {
      return `${val.slice(0, 8)}…${val.slice(-4)}`;
    }
    text = val;
  } else if (typeof val === 'number' || typeof val === 'boolean') {
    return String(val);
  } else {
    try {
      text = JSON.stringify(val);
    } catch {
      text = String(val);
    }
  }
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

/**
 * Determine which architectural stratum (L0–L4) a dataset belongs to.
 * Uses explicit multi-layer namespace prefixes (`original/`, `source/`, `extracted/`, `linked/`, `answers/`)
 * or explicit `layer:<id>` dataset tags when present, and falls back deterministically to DDK role/derivation topology.
 */
export function datasetLayer(
  snapshot: CatalogSnapshot, dataset: CatalogDataset, downstream?: boolean, check?: () => void,
): LayerId {
  const prefix = dataset.alias.includes('/') ? dataset.alias.split('/', 1)[0] : '';
  if (isLayerId(prefix)) {
    return prefix;
  }
  const explicitTags = [...(dataset.tags ?? []), ...(dataset.contract?.tags ?? [])];
  for (const tag of explicitTags) {
    check?.();
    if (typeof tag === 'string' && tag.startsWith('layer:')) {
      const candidate = tag.slice('layer:'.length);
      if (isLayerId(candidate)) {
        return candidate;
      }
    }
  }
  if (dataset.role === 'original') return 'original';
  if (dataset.role === 'source_record') return 'source';
  if (dataset.role === 'application') return 'answers';
  if (dataset.role === 'evidence') {
    return dataset.origin === 'publisher' ? 'original' : 'linked';
  }
  const fedDownstream = downstream ?? (
    snapshot.catalog.recipes.some(
      (r) =>
        r.resultDataset &&
        r.resultDataset !== dataset.alias &&
        r.resultDataset !== dataset.id &&
        Object.values(r.inputs).some(
          (inp) =>
            typeof inp === 'string' &&
            (normalizeDatasetRef(inp) === dataset.alias || inp === dataset.id),
        ),
    ) ||
    getSnapshotIndex(snapshot)
      .productionsForDataset(dataset)
      .some(
        (p) =>
          p.inputs.includes(dataset.alias) &&
          p.outputs.some((out) => out !== dataset.alias && out !== dataset.id),
      ));
  if (!fedDownstream) return 'answers';
  if (/(section|reading|extract|chunk|heading|segment|body)/i.test(dataset.alias)) {
    return 'extracted';
  }
  return 'linked';
}

function humanizeSlug(slug: string): string {
  const cleaned = slug
    .replace(/-product$/i, '')
    .replace(/^(original|source|extracted|linked|answers)[-/]/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  if (!cleaned) return 'General';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/** Resolve the ODPS Data Product / Source Family grouping for a dataset. */
export function datasetFamily(snapshot: CatalogSnapshot, dataset: CatalogDataset): {
  id: string;
  label: string;
} {
  for (const product of snapshot.catalog.products) {
    const matches = product.ports.some((port) => {
      const target = normalizeDatasetRef(port.dataset);
      return (
        target === dataset.alias ||
        target === dataset.id ||
        (dataset.alias.includes('/') && dataset.alias.endsWith(`/${target}`))
      );
    });
    if (matches) {
      return {
        id: product.alias || product.id,
        label: humanizeSlug(product.alias || product.id.split(':').pop() || 'Product'),
      };
    }
  }
  const layer = datasetLayer(snapshot, dataset);
  return { id: `layer-${layer}`, label: LAYER_META[layer].title };
}

export type DataMapColumnPreview = {
  name: string;
  typeLabel: string;
  fullType: string;
  isPrimaryKey: boolean;
  required: boolean;
  description?: string;
  examples: unknown[];
  formattedExamples: string[];
};

export type DataMapPeerBridge = {
  id: string;
  sourceDatasetId: string;
  sourceFields: string;
  peerCatalog: string;
  peerCatalogLabel: string;
  peerDataset?: string;
  peerKeyFields: string;
  externalTarget: string;
  meaning: string;
};

export type DataMapNode = {
  id: string;
  alias: string;
  shortAlias: string;
  title: string;
  purpose?: string;
  rowMeaning?: string;
  layer: LayerId;
  familyId: string;
  familyLabel: string;
  origin?: string;
  role?: string;
  model?: CatalogDataset['model'];
  physicalKind: 'table' | 'view';
  fieldCount: number;
  primaryKeys: string[];
  columns: DataMapColumnPreview[];
  schemaSampleRows: Record<string, string>[];
  operationalLoops: { targetId: string; targetTitle: string }[];
  peerBridges: DataMapPeerBridge[];
  accessState: string;
  concepts: string[];
  dataset: CatalogDataset;
};

export type DataMapEdgeKind = 'relationship' | 'recipe';

export type DataMapEdge = {
  id: string;
  kind: DataMapEdgeKind;
  /** True when backed by explicit DDK causal lineage (recipe, job production, declared derivation, or ODCS transformSourceObjects). */
  isCausalDerivation: boolean;
  derivationBasis?: 'recipe' | 'production' | 'transform' | 'declared';
  fromId: string;
  toId: string;
  /** Ordered upstream (producer / parent hub) -> downstream (produced / dependent child). */
  upstreamId: string;
  downstreamId: string;
  fromLayer: LayerId;
  toLayer: LayerId;
  sourceFields: string;
  targetFields: string;
  upstreamFields: string;
  downstreamFields: string;
  cardinality?: string;
  match?: string;
  meaning: string;
  recipeId?: string;
  relationship?: CatalogRelationship;
  recipe?: CatalogRecipe;
};

export type DataMapConceptSummary = {
  urn: string;
  shortName: string;
  kind: 'identifier' | 'attribute';
  description?: string;
  datasetIds: string[];
  fieldBindings: { datasetId: string; datasetTitle: string; layer: LayerId; fieldPath: string }[];
};

export type DataMapGraph = {
  nodes: DataMapNode[];
  nodeById: Map<string, DataMapNode>;
  byLayer: Record<LayerId, DataMapNode[]>;
  familiesInSource: { id: string; label: string; count: number }[];
  familiesInExtracted: { id: string; label: string; count: number }[];
  edges: DataMapEdge[];
  concepts: DataMapConceptSummary[];
  externalRelationships: DataMapPeerBridge[];
};

function friendlyPeerCatalogLabel(urn: string): string {
  if (/spicygov/i.test(urn)) return 'SpicyGov';
  if (/spicycongress/i.test(urn)) return 'SpicyCongress';
  const tail = urn.split(':').filter(Boolean).slice(-2).join(':');
  return tail || urn;
}

function resolveDatasetNode(
  ref: string,
  byId: Map<string, DataMapNode>,
  byAlias: Map<string, DataMapNode>,
): DataMapNode | undefined {
  const norm = normalizeDatasetRef(ref);
  return byId.get(ref) ?? byAlias.get(ref) ?? byAlias.get(norm);
}

type DerivationInfo = {
  upstreamId: string;
  downstreamId: string;
  basis: 'recipe' | 'production' | 'transform' | 'declared';
  label: string;
  dialect?: string;
  meaning: string;
  recipe?: CatalogRecipe;
};

export type ReadPresetFilter = {
  column: string;
  op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'in';
  value: unknown;
};

export type ReadPresetSort = {
  column: string;
  direction: 'asc' | 'desc';
};

export type ReadPreset = {
  id: string;
  dataset: string;
  title: string;
  description?: string;
  columns?: string[];
  filters?: ReadPresetFilter[];
  sort?: ReadPresetSort[];
  limit?: number;
};

type ScopedExtensionValue = {
  namespace: string;
  value: unknown;
};

const VALID_READ_PRESET_OPS = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'in']);

function collectProjectExtensionValues(
  snapshot: CatalogSnapshot,
  extensionUri: string,
): ScopedExtensionValue[] {
  const out: ScopedExtensionValue[] = [];
  const exts = snapshot.catalog.extensions as Record<string, unknown> | undefined;
  const assembly = exts?.['urn:ddk:catalog:assembly'] as Record<string, unknown> | undefined;
  const projectExtensions = Array.isArray(assembly?.projectExtensions)
    ? (assembly.projectExtensions as Array<Record<string, unknown>>)
    : [];
  const rootProject = snapshot.catalog.project;
  for (const row of projectExtensions) {
    if (!row || typeof row !== 'object') continue;
    const proj = row.project as Record<string, unknown> | undefined;
    if (!proj || typeof proj !== 'object') continue;
    if (typeof proj.id !== 'string' || typeof proj.version !== 'string') continue;
    if (typeof row.namespace !== 'string') continue;
    if (
      row.namespace === '' &&
      (proj.id !== rootProject.id || proj.version !== rootProject.version)
    ) {
      continue;
    }
    const extObj =
      row.extensions && typeof row.extensions === 'object'
        ? (row.extensions as Record<string, unknown>)
        : undefined;
    if (extObj && Object.hasOwn(extObj, extensionUri)) {
      out.push({ namespace: row.namespace, value: extObj[extensionUri] });
    }
  }
  if (exts && Object.hasOwn(exts, extensionUri)) {
    out.push({ namespace: '', value: exts[extensionUri] });
  }
  return out;
}

function resolveScopedDataset(
  snapshot: CatalogSnapshot,
  namespace: string,
  rawRef: string,
): CatalogDataset | undefined {
  const ref = rawRef.trim();
  if (!ref) return undefined;
  if (!namespace) {
    return snapshot.catalog.datasets.find((d) => d.id === ref || d.alias === ref);
  }
  const prefix = `${namespace}/`;
  const scopedAlias = ref.startsWith(prefix) ? ref : `${prefix}${ref}`;
  return snapshot.catalog.datasets.find(
    (d) => d.alias.startsWith(prefix) && (d.id === ref || d.alias === scopedAlias || d.alias === ref),
  );
}

function resolveScopedDatasetNode(
  namespace: string,
  ref: string,
  byId: Map<string, DataMapNode>,
  byAlias: Map<string, DataMapNode>,
): DataMapNode | undefined {
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  if (!namespace) {
    return resolveDatasetNode(trimmed, byId, byAlias);
  }
  const prefix = `${namespace}/`;
  const scopedAlias = trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
  const byScoped =
    byAlias.get(scopedAlias) ?? byAlias.get(normalizeDatasetRef(scopedAlias));
  if (byScoped && byScoped.alias.startsWith(prefix)) return byScoped;
  const byExactId = byId.get(trimmed);
  if (byExactId && byExactId.alias.startsWith(prefix)) return byExactId;
  return undefined;
}

function presetWireValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(presetWireValue);
  if (!isObject(value) || isExactNumber(value)) return value;
  return Object.fromEntries(exactObjectEntries(value).map(([key, item]) => [key, presetWireValue(item)]));
}

function parseAtomicReadPreset(
  raw: unknown,
  resolvedDataset: CatalogDataset,
): ReadPreset | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  if (!id || !title) return null;

  let columns: string[] | undefined;
  if (item.columns !== undefined) {
    if (!Array.isArray(item.columns) || item.columns.length === 0 || item.columns.length > 256) return null;
    columns = [];
    for (const col of item.columns) {
      if (typeof col !== 'string' || !col.trim() || col.trim().length > 128) return null;
      columns.push(col.trim());
    }
    if (new Set(columns).size !== columns.length) return null;
  }

  const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(presetWireValue(value))).byteLength;
  let filters: ReadPresetFilter[] | undefined;
  if (item.filters !== undefined) {
    if (!Array.isArray(item.filters) || item.filters.length > 32) return null;
    filters = [];
    for (const rawFilter of item.filters) {
      if (!rawFilter || typeof rawFilter !== 'object' || Array.isArray(rawFilter)) return null;
      const flt = rawFilter as Record<string, unknown>;
      const col = typeof flt.column === 'string' ? flt.column.trim() : '';
      const op = typeof flt.op === 'string' ? flt.op : '';
      if (!col || col.length > 128 || !VALID_READ_PRESET_OPS.has(op) || !Object.hasOwn(flt, 'value')) return null;
      if (op === 'in' && (!Array.isArray(flt.value) || flt.value.length < 1 || flt.value.length > 256)) return null;
      if (byteLength(flt.value) > READ_PRESET_VALUE_BYTES) return null;
      filters.push({
        column: col,
        op: op as ReadPresetFilter['op'],
        value: flt.value,
      });
    }
  }

  let sort: ReadPresetSort[] | undefined;
  if (item.sort !== undefined) {
    if (!Array.isArray(item.sort) || item.sort.length < 1 || item.sort.length > 8) return null;
    sort = [];
    for (const rawSort of item.sort) {
      if (!rawSort || typeof rawSort !== 'object' || Array.isArray(rawSort)) return null;
      const srt = rawSort as Record<string, unknown>;
      const col = typeof srt.column === 'string' ? srt.column.trim() : '';
      const direction = srt.direction;
      if (!col || col.length > 128 || (direction !== 'asc' && direction !== 'desc')) return null;
      sort.push({ column: col, direction });
    }
  }

  let limit: number | undefined;
  if (item.limit !== undefined) {
    if (typeof item.limit !== 'number' || !Number.isInteger(item.limit) || item.limit < 1 || item.limit > 100) {
      return null;
    }
    limit = item.limit;
  }

  const readOptions = { columns, filters, sort, limit };
  if (byteLength(readOptions) > READ_PRESET_BYTES) return null;

  return {
    id,
    dataset: resolvedDataset.alias,
    title,
    ...(typeof item.description === 'string' && item.description.trim()
      ? { description: item.description.trim() }
      : {}),
    ...(columns ? { columns } : {}),
    ...(filters ? { filters } : {}),
    ...(sort ? { sort } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

export function extractReadPresets(
  snapshot: CatalogSnapshot,
  dataset?: Pick<CatalogDataset, 'id' | 'alias'>,
): ReadPreset[] {
  const seen = new Set<string>();
  const presets: ReadPreset[] = [];
  for (const { namespace, value } of collectProjectExtensionValues(snapshot, 'urn:ddk:read-presets')) {
    const rows = Array.isArray(value) ? value : [value];
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const dsRef = typeof item.dataset === 'string' ? item.dataset.trim() : '';
      if (!dsRef) continue;
      const resolvedDs = resolveScopedDataset(snapshot, namespace, dsRef);
      if (!resolvedDs) continue;
      if (dataset && resolvedDs.alias !== dataset.alias && resolvedDs.id !== dataset.id) continue;
      const parsed = parseAtomicReadPreset(raw, resolvedDs);
      if (!parsed) continue;
      const dedupKey = `${namespace}:${resolvedDs.id}:${parsed.id}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      presets.push(parsed);
    }
  }
  return presets;
}

export function buildDataMapGraph(snapshot: CatalogSnapshot): DataMapGraph {
  const nodeById = new Map<string, DataMapNode>();
  const nodeByAlias = new Map<string, DataMapNode>();
  const nodeByExactAlias = new Map<string, DataMapNode>();

  const conceptMap = new Map<string, Set<string>>();
  for (const concept of snapshot.catalog.concepts ?? []) {
    for (const f of concept.fields) {
      if (f.catalog) continue;
      const key = normalizeDatasetRef(f.dataset);
      const set = conceptMap.get(key) ?? new Set<string>();
      set.add(concept.concept);
      conceptMap.set(key, set);
    }
  }

  const rawLoopRefs = new Map<string, string[]>();

  const nodes: DataMapNode[] = snapshot.catalog.datasets.map((ds) => {
    const layer = datasetLayer(snapshot, ds);
    const family = datasetFamily(snapshot, ds);
    const intro = datasetIntroduction(snapshot, ds);
    const def = snapshot.definitions?.[ds.alias];
    const props = def?.properties ?? [];
    const pks = props.filter((p) => p.primaryKey === true).map((p) => p.name);
    const physicalKind =
      typeof def?.physicalType === 'string' && def.physicalType.toLowerCase() === 'view'
        ? 'view'
        : 'table';

    // Check ODCS customProperties for declared operational feedback loops (e.g. url_state -> captures)
    const customProps = Array.isArray(def?.customProperties)
      ? (def.customProperties as { vendor?: string; property?: string; value?: unknown }[])
      : [];
    for (const cp of customProps) {
      if (cp.vendor === 'ddk' && cp.property === 'operationalLoopTo' && Array.isArray(cp.value)) {
        rawLoopRefs.set(
          ds.id,
          cp.value.filter((x): x is string => typeof x === 'string'),
        );
      }
    }

    const columns: DataMapColumnPreview[] = props.map((p) => {
      const rawExamples = Array.isArray(p.examples) ? (p.examples as unknown[]) : [];
      return {
        name: p.name,
        typeLabel: compactTypeLabel(p),
        fullType: String(p.physicalType || p.logicalType || 'string'),
        isPrimaryKey: p.primaryKey === true,
        required: p.required === true,
        description: typeof p.description === 'string' ? p.description : undefined,
        examples: rawExamples,
        formattedExamples: rawExamples.map((v) => formatSampleValue(v, 36)),
      };
    });

    const maxSampleCount = columns.reduce((acc, c) => Math.max(acc, c.examples.length), 0);
    const sampleRowCount = Math.min(2, maxSampleCount);
    const schemaSampleRows: Record<string, string>[] = [];
    for (let rIdx = 0; rIdx < sampleRowCount; rIdx += 1) {
      const row: Record<string, string> = {};
      for (const col of columns) {
        const val =
          col.examples[rIdx] !== undefined
            ? col.examples[rIdx]
            : col.examples[0] !== undefined
              ? col.examples[0]
              : undefined;
        row[col.name] = val !== undefined ? formatSampleValue(val, 44) : '—';
      }
      schemaSampleRows.push(row);
    }

    const shortAlias = ds.alias.includes('/') ? ds.alias.split('/').slice(1).join('/') : ds.alias;
    const concepts = [...(conceptMap.get(ds.alias) ?? conceptMap.get(ds.id) ?? [])];
    const tableDescription =
      ds.description?.trim() ||
      (typeof def?.description === 'string' && !intro.technicalDescription
        ? def.description.trim()
        : undefined) ||
      intro.purpose ||
      intro.rowMeaning;
    const node: DataMapNode = {
      id: ds.id,
      alias: ds.alias,
      shortAlias,
      title: titleOf(ds),
      purpose: tableDescription,
      rowMeaning: intro.rowMeaning,
      layer,
      familyId: family.id,
      familyLabel: family.label,
      origin: ds.origin,
      role: ds.role,
      model: ds.model,
      physicalKind,
      fieldCount: props.length,
      primaryKeys: pks,
      columns,
      schemaSampleRows,
      operationalLoops: [],
      peerBridges: [],
      accessState: datasetRecordAccess(snapshot, ds).state,
      concepts,
      dataset: ds,
    };
    nodeById.set(ds.id, node);
    nodeByAlias.set(ds.alias, node);
    nodeByAlias.set(shortAlias, node);
    nodeByExactAlias.set(ds.alias, node);
    return node;
  });

  // Resolve operationalLoopTo references now that all nodes are indexed
  for (const [nodeId, refs] of rawLoopRefs.entries()) {
    const srcNode = nodeById.get(nodeId);
    if (!srcNode) continue;
    for (const ref of refs) {
      const tgt = resolveDatasetNode(ref, nodeById, nodeByAlias);
      if (tgt && tgt.id !== srcNode.id) {
        srcNode.operationalLoops.push({ targetId: tgt.id, targetTitle: tgt.title });
      }
    }
  }

  const byLayer: Record<LayerId, DataMapNode[]> = {
    original: [],
    source: [],
    extracted: [],
    linked: [],
    answers: [],
  };
  for (const node of nodes) {
    byLayer[node.layer].push(node);
  }
  for (const layer of LAYER_ORDER) {
    byLayer[layer].sort(
      (a, b) => a.familyLabel.localeCompare(b.familyLabel) || a.title.localeCompare(b.title),
    );
  }

  function summarizeFamilies(layerNodes: DataMapNode[]) {
    const counts = new Map<string, { id: string; label: string; count: number }>();
    for (const node of layerNodes) {
      const existing = counts.get(node.familyId);
      if (existing) existing.count += 1;
      else counts.set(node.familyId, { id: node.familyId, label: node.familyLabel, count: 1 });
    }
    return [...counts.values()].sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label),
    );
  }

  const familiesInSource = summarizeFamilies(byLayer.source);
  const familiesInExtracted = summarizeFamilies(byLayer.extracted);

  // 1. Collect authoritative DDK causal derivations (`upstream -> downstream`) from:
  //    (a) catalog.recipes (inputs -> resultDataset)
  //    (b) catalog.productions (inputs -> outputs)
  //    (c) ODCS v3.2.0 `transformSourceObjects` on dataset columns
  //    (d) project extensions `urn:ddk:lineage:derivations`
  const causalDerivations = new Map<string, DerivationInfo>();

  for (const recipe of snapshot.catalog.recipes) {
    if (!recipe.resultDataset) continue;
    const outNode = resolveDatasetNode(recipe.resultDataset, nodeById, nodeByAlias);
    if (!outNode) continue;
    for (const [paramAlias, inp] of Object.entries(recipe.inputs)) {
      if (typeof inp !== 'string') continue;
      const inNode = resolveDatasetNode(inp, nodeById, nodeByAlias);
      if (!inNode || inNode.id === outNode.id) continue;
      causalDerivations.set(`${inNode.id}->${outNode.id}`, {
        upstreamId: inNode.id,
        downstreamId: outNode.id,
        basis: 'recipe',
        label: paramAlias,
        dialect: recipe.dialect,
        meaning: recipe.title || `Derived by SQL recipe (${recipe.sql})`,
        recipe,
      });
    }
  }

  for (const prod of snapshot.catalog.productions ?? []) {
    for (const outRef of prod.outputs) {
      const outNode = resolveDatasetNode(outRef, nodeById, nodeByAlias);
      if (!outNode) continue;
      for (const inRef of prod.inputs) {
        const inNode = resolveDatasetNode(inRef, nodeById, nodeByAlias);
        if (!inNode || inNode.id === outNode.id) continue;
        const key = `${inNode.id}->${outNode.id}`;
        if (!causalDerivations.has(key)) {
          causalDerivations.set(key, {
            upstreamId: inNode.id,
            downstreamId: outNode.id,
            basis: 'production',
            label: inNode.shortAlias,
            meaning: `Produced by job ${prod.alias}`,
          });
        }
      }
    }
  }

  for (const outNode of nodes) {
    const def = snapshot.definitions?.[outNode.alias];
    const props = def?.properties ?? [];
    const ownColNames = new Set(props.map((p) => p.name));
    for (const prop of props) {
      const tso = Array.isArray(prop.transformSourceObjects)
        ? (prop.transformSourceObjects as unknown[])
        : [];
      for (const rawRef of tso) {
        if (typeof rawRef !== 'string') continue;
        const norm = normalizeDatasetRef(rawRef);
        // Ignore bare local column projections on the same table (e.g. "committee" on FEC tables)
        if (!rawRef.includes('/') && ownColNames.has(rawRef)) continue;
        const inNode = nodeById.get(rawRef) ?? nodeByExactAlias.get(norm);
        if (!inNode || inNode.id === outNode.id) continue;
        const key = `${inNode.id}->${outNode.id}`;
        if (!causalDerivations.has(key)) {
          const desc =
            typeof prop.transformDescription === 'string'
              ? prop.transformDescription
              : `${outNode.title} derives ${prop.name} from ${inNode.title}.`;
          causalDerivations.set(key, {
            upstreamId: inNode.id,
            downstreamId: outNode.id,
            basis: 'transform',
            label: prop.name,
            meaning: desc,
          });
        }
      }
    }
  }

  for (const { namespace, value: rawExtVal } of collectProjectExtensionValues(
    snapshot,
    'urn:ddk:lineage:derivations',
  )) {
    const entries = Array.isArray(rawExtVal) ? rawExtVal : [rawExtVal];
    for (const rawEntry of entries) {
      if (!rawEntry || typeof rawEntry !== 'object') continue;
      const entry = rawEntry as Record<string, unknown>;
      const upRef = typeof entry.upstream === 'string' ? entry.upstream.trim() : '';
      const downRef = typeof entry.downstream === 'string' ? entry.downstream.trim() : '';
      if (!upRef || !downRef) continue;
      const inNode = resolveScopedDatasetNode(namespace, upRef, nodeById, nodeByAlias);
      const outNode = resolveScopedDatasetNode(namespace, downRef, nodeById, nodeByAlias);
      if (!inNode || !outNode || inNode.id === outNode.id) continue;
      const key = `${inNode.id}->${outNode.id}`;
      if (!causalDerivations.has(key)) {
        const label =
          typeof entry.label === 'string' && entry.label.trim()
            ? entry.label.trim()
            : inNode.shortAlias;
        const meaning =
          typeof entry.meaning === 'string' && entry.meaning.trim()
            ? entry.meaning.trim()
            : `${outNode.title} is derived from ${inNode.title}.`;
        causalDerivations.set(key, {
          upstreamId: inNode.id,
          downstreamId: outNode.id,
          basis: 'declared',
          label,
          ...(typeof entry.dialect === 'string' && entry.dialect.trim()
            ? { dialect: entry.dialect.trim() }
            : {}),
          meaning,
        });
      }
    }
  }

  // 2. Build edges from `CatalogRelationship`s, letting explicit causal derivation govern
  //    upstream->downstream direction (so `captures -> originals` N:1 deduplication and
  //    `captures -> url_state` N:1 rollup orient causally as `captures ──▶ originals` and `captures ──▶ url_state`!).
  const edges: DataMapEdge[] = [];
  const externalRelationships: DataMapGraph['externalRelationships'] = [];
  const coveredCausalPairs = new Set<string>();
  const layerRank = (l: LayerId) => LAYER_ORDER.indexOf(l);

  for (const rel of snapshot.catalog.relationships) {
    const srcNode = resolveDatasetNode(rel.source.dataset, nodeById, nodeByAlias);
    if (!srcNode) continue;
    if ('external' in rel.target && rel.target.external) {
      const bridge: DataMapPeerBridge = {
        id: rel.id,
        sourceDatasetId: srcNode.id,
        sourceFields: formatKeyTuple(rel.source.paths),
        peerCatalog: rel.target.external,
        peerCatalogLabel: friendlyPeerCatalogLabel(rel.target.external),
        peerDataset: rel.target.externalDataset,
        peerKeyFields: (rel.target.externalKeyFields ?? []).join(', '),
        externalTarget: rel.target.externalDataset
          ? `${rel.target.external}:${rel.target.externalDataset}`
          : rel.target.external,
        meaning: rel.meaning,
      };
      externalRelationships.push(bridge);
      srcNode.peerBridges.push(bridge);
      continue;
    }
    if ('catalog' in rel.target && rel.target.catalog) {
      const bridge: DataMapPeerBridge = {
        id: rel.id,
        sourceDatasetId: srcNode.id,
        sourceFields: formatKeyTuple(rel.source.paths),
        peerCatalog: rel.target.catalog,
        peerCatalogLabel: friendlyPeerCatalogLabel(rel.target.catalog),
        peerDataset: rel.target.dataset,
        peerKeyFields: formatKeyTuple(rel.target.paths),
        externalTarget: `${rel.target.catalog}:${rel.target.dataset}`,
        meaning: rel.meaning,
      };
      externalRelationships.push(bridge);
      srcNode.peerBridges.push(bridge);
      continue;
    }
    if (!('dataset' in rel.target) || !rel.target.dataset) continue;
    const tgtNode = resolveDatasetNode(rel.target.dataset, nodeById, nodeByAlias);
    if (!tgtNode || tgtNode.id === srcNode.id) continue;

    const forwardCausal = causalDerivations.get(`${srcNode.id}->${tgtNode.id}`);
    const reverseCausal = causalDerivations.get(`${tgtNode.id}->${srcNode.id}`);

    let targetIsUpstream: boolean;
    let matchedDerivation: DerivationInfo | undefined;

    if (forwardCausal && !reverseCausal) {
      // `srcNode` causally produces `tgtNode` (e.g., `captures` produces `originals` or `url_state`)!
      targetIsUpstream = false;
      matchedDerivation = forwardCausal;
      coveredCausalPairs.add(`${srcNode.id}->${tgtNode.id}`);
    } else if (reverseCausal && !forwardCausal) {
      // `tgtNode` causally produces `srcNode` (e.g., `originals` produces `response_roles` or L1/L2)!
      targetIsUpstream = true;
      matchedDerivation = reverseCausal;
      coveredCausalPairs.add(`${tgtNode.id}->${srcNode.id}`);
    } else {
      const srcRank = layerRank(srcNode.layer);
      const tgtRank = layerRank(tgtNode.layer);
      targetIsUpstream =
        tgtRank < srcRank || (tgtRank === srcRank && rel.cardinality !== 'one_to_many');
      if (forwardCausal) coveredCausalPairs.add(`${srcNode.id}->${tgtNode.id}`);
      if (reverseCausal) coveredCausalPairs.add(`${tgtNode.id}->${srcNode.id}`);
    }

    const upstream = targetIsUpstream ? tgtNode : srcNode;
    const downstream = targetIsUpstream ? srcNode : tgtNode;
    const srcFields = formatKeyTuple(rel.source.paths);
    const tgtFields = formatKeyTuple(rel.target.paths);

    edges.push({
      id: rel.id,
      kind: 'relationship',
      isCausalDerivation: Boolean(matchedDerivation),
      derivationBasis: matchedDerivation?.basis,
      fromId: srcNode.id,
      toId: tgtNode.id,
      upstreamId: upstream.id,
      downstreamId: downstream.id,
      fromLayer: upstream.layer,
      toLayer: downstream.layer,
      sourceFields: srcFields,
      targetFields: tgtFields,
      upstreamFields: targetIsUpstream ? tgtFields : srcFields,
      downstreamFields: targetIsUpstream ? srcFields : tgtFields,
      cardinality: rel.cardinality,
      match: rel.match,
      meaning: matchedDerivation ? `${rel.meaning} (${matchedDerivation.meaning})` : rel.meaning,
      recipeId: matchedDerivation?.recipe?.id,
      relationship: rel,
      recipe: matchedDerivation?.recipe,
    });
  }

  // 3. Emit remaining causal derivation edges (`recipes`, `productions`, `transformSourceObjects`)
  //    that do not duplicate an existing pair
  const existingUndirectedPairs = new Set(
    edges.flatMap((e) => [`${e.upstreamId}->${e.downstreamId}`, `${e.downstreamId}->${e.upstreamId}`]),
  );

  for (const [pairKey, deriv] of causalDerivations.entries()) {
    if (coveredCausalPairs.has(pairKey) || existingUndirectedPairs.has(pairKey)) continue;
    const inNode = nodeById.get(deriv.upstreamId);
    const outNode = nodeById.get(deriv.downstreamId);
    if (!inNode || !outNode) continue;
    existingUndirectedPairs.add(pairKey);
    edges.push({
      id: `deriv:${deriv.basis}:${inNode.alias}->${outNode.alias}`,
      kind: 'recipe',
      isCausalDerivation: true,
      derivationBasis: deriv.basis,
      fromId: inNode.id,
      toId: outNode.id,
      upstreamId: inNode.id,
      downstreamId: outNode.id,
      fromLayer: inNode.layer,
      toLayer: outNode.layer,
      sourceFields: deriv.label,
      targetFields: outNode.shortAlias,
      upstreamFields: deriv.label,
      downstreamFields: outNode.shortAlias,
      cardinality:
        deriv.basis === 'transform'
          ? 'odcs_transform'
          : deriv.basis === 'declared'
            ? 'declared_derivation'
            : `${deriv.basis}_derivation`,
      match: deriv.dialect || deriv.basis,
      meaning: deriv.meaning,
      recipeId: deriv.recipe?.id,
      recipe: deriv.recipe,
    });
  }

  const concepts: DataMapConceptSummary[] = (snapshot.catalog.concepts ?? [])
    .map((c: CatalogConcept) => {
      const bindings: DataMapConceptSummary['fieldBindings'] = [];
      const dsSet = new Set<string>();
      for (const f of c.fields) {
        if (f.catalog) continue;
        const node = resolveDatasetNode(f.dataset, nodeById, nodeByAlias);
        if (!node) continue;
        dsSet.add(node.id);
        bindings.push({
          datasetId: node.id,
          datasetTitle: node.title,
          layer: node.layer,
          fieldPath: formatFieldPath(f.path),
        });
      }
      const shortName = c.definition || c.concept.split(':').pop() || c.concept;
      return {
        urn: c.concept,
        shortName,
        kind: c.conceptKind ?? 'identifier',
        description: c.description,
        datasetIds: [...dsSet],
        fieldBindings: bindings,
      };
    })
    .filter((c) => c.datasetIds.length > 0)
    .sort((a, b) => b.datasetIds.length - a.datasetIds.length || a.shortName.localeCompare(b.shortName));

  return {
    nodes,
    nodeById,
    byLayer,
    familiesInSource,
    familiesInExtracted,
    edges,
    concepts,
    externalRelationships,
  };
}

export type HierarchicalNodeItem = {
  node: DataMapNode;
  /** Depth inside this tier/shelf tree: 0 = Tier Root/Hub, 1 = direct child, 2 = grandchild */
  depth: number;
  parentNode?: DataMapNode;
  parentEdge?: DataMapEdge;
  isLastSibling: boolean;
  /** Number of transitive dependents inside the same tier/shelf */
  intraDescendantCount: number;
  /** Total direct downstream dependents across all layers */
  totalDownstreamCount: number;
  /** Other upstream parents (from earlier layers or sibling shelves/hubs) */
  otherUpstreamSources: { id: string; title: string; layer: LayerId; joinKey: string }[];
  /** Downstream targets inside the same tier when a secondary root also feeds a shared child (e.g. `acquisitions -> originals`) */
  secondaryIntraTargets: { id: string; title: string }[];
};

/**
 * Arrange nodes within a tier (or L1 Source Family shelf) into an explicit parent -> child
 * dependency tree driven by causal derivations (`recipes`, `productions`, `transformSourceObjects`)
 * and entity containment relationships.
 */
export function arrangeHierarchicalGroup(
  groupNodes: DataMapNode[],
  graph: DataMapGraph,
): HierarchicalNodeItem[] {
  if (groupNodes.length === 0) return [];
  const groupIds = new Set(groupNodes.map((n) => n.id));
  const nodeMap = new Map(groupNodes.map((n) => [n.id, n]));

  const globalDownCount = new Map<string, number>();
  for (const e of graph.edges) {
    globalDownCount.set(e.upstreamId, (globalDownCount.get(e.upstreamId) ?? 0) + 1);
  }

  const intraAllParents = new Map<string, DataMapEdge[]>();
  for (const e of graph.edges) {
    if (groupIds.has(e.upstreamId) && groupIds.has(e.downstreamId) && e.upstreamId !== e.downstreamId) {
      const list = intraAllParents.get(e.downstreamId) ?? [];
      list.push(e);
      intraAllParents.set(e.downstreamId, list);
    }
  }

  // When a table/view declares explicit causal derivations (SQL recipe, job, or ODCS transformSourceObjects),
  // only its causal inputs govern its hierarchy parent (so a side FK like `url_state.response_sha256 -> originals`
  // never overrides `SELECT ... FROM captures GROUP BY requested_url`).
  const intraParents = new Map<string, DataMapEdge[]>();
  const intraChildrenEdges = new Map<string, DataMapEdge[]>();
  const intraOutCount = new Map<string, number>();
  for (const [childId, parentEdges] of intraAllParents.entries()) {
    const causalOnly = parentEdges.filter((e) => e.isCausalDerivation);
    const effective = causalOnly.length > 0 ? causalOnly : parentEdges;
    intraParents.set(childId, effective);
    for (const e of effective) {
      const cList = intraChildrenEdges.get(e.upstreamId) ?? [];
      cList.push(e);
      intraChildrenEdges.set(e.upstreamId, cList);
      intraOutCount.set(e.upstreamId, (intraOutCount.get(e.upstreamId) ?? 0) + 1);
    }
  }

  const depthMemo = new Map<string, number>();
  const visiting = new Set<string>();
  function computeDepth(id: string): number {
    if (depthMemo.has(id)) return depthMemo.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let maxParentDepth = -1;
    for (const edge of intraParents.get(id) ?? []) {
      const pDepth = computeDepth(edge.upstreamId);
      if (pDepth > maxParentDepth) maxParentDepth = pDepth;
    }
    visiting.delete(id);
    const d = Math.min(3, maxParentDepth + 1);
    depthMemo.set(id, d);
    return d;
  }
  for (const n of groupNodes) computeDepth(n.id);

  const primaryParentEdge = new Map<string, DataMapEdge>();
  const childrenByParent = new Map<string, DataMapNode[]>();
  const roots: DataMapNode[] = [];

  for (const n of groupNodes) {
    const myDepth = depthMemo.get(n.id) ?? 0;
    const candidates = (intraParents.get(n.id) ?? []).filter(
      (e) => (depthMemo.get(e.upstreamId) ?? 0) < myDepth,
    );
    if (candidates.length === 0) {
      roots.push(n);
      continue;
    }
    candidates.sort((a, b) => {
      const dDiff = (depthMemo.get(b.upstreamId) ?? 0) - (depthMemo.get(a.upstreamId) ?? 0);
      if (dDiff !== 0) return dDiff;
      const intraDiff = (intraOutCount.get(b.upstreamId) ?? 0) - (intraOutCount.get(a.upstreamId) ?? 0);
      if (intraDiff !== 0) return intraDiff;
      return (globalDownCount.get(b.upstreamId) ?? 0) - (globalDownCount.get(a.upstreamId) ?? 0);
    });
    const chosen = candidates[0];
    primaryParentEdge.set(n.id, chosen);
    const sibs = childrenByParent.get(chosen.upstreamId) ?? [];
    sibs.push(n);
    childrenByParent.set(chosen.upstreamId, sibs);
  }

  const descendantCount = new Map<string, number>();
  function countDescendants(id: string): number {
    if (descendantCount.has(id)) return descendantCount.get(id)!;
    let total = 0;
    for (const child of childrenByParent.get(id) ?? []) {
      total += 1 + countDescendants(child.id);
    }
    descendantCount.set(id, total);
    return total;
  }
  for (const n of groupNodes) countDescendants(n.id);

  const sortNodes = (list: DataMapNode[]) =>
    list.sort((a, b) => {
      const descDiff = (descendantCount.get(b.id) ?? 0) - (descendantCount.get(a.id) ?? 0);
      if (descDiff !== 0) return descDiff;
      const intraDiff = (intraOutCount.get(b.id) ?? 0) - (intraOutCount.get(a.id) ?? 0);
      if (intraDiff !== 0) return intraDiff;
      const downDiff = (globalDownCount.get(b.id) ?? 0) - (globalDownCount.get(a.id) ?? 0);
      if (downDiff !== 0) return downDiff;
      return a.title.localeCompare(b.title);
    });

  sortNodes(roots);
  for (const sibs of childrenByParent.values()) sortNodes(sibs);

  const allUpstreamByNode = new Map<string, DataMapEdge[]>();
  for (const e of graph.edges) {
    const arr = allUpstreamByNode.get(e.downstreamId) ?? [];
    arr.push(e);
    allUpstreamByNode.set(e.downstreamId, arr);
  }

  const ordered: HierarchicalNodeItem[] = [];
  function walk(node: DataMapNode, depth: number, isLastSibling: boolean) {
    const pEdge = primaryParentEdge.get(node.id);
    const pNode = pEdge ? nodeMap.get(pEdge.upstreamId) : undefined;
    const otherUp = (allUpstreamByNode.get(node.id) ?? [])
      .filter((e) => e.id !== pEdge?.id)
      .map((e) => {
        const up = graph.nodeById.get(e.upstreamId);
        return up
          ? { id: up.id, title: up.title, layer: up.layer, joinKey: e.downstreamFields }
          : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const directTreeKids = new Set((childrenByParent.get(node.id) ?? []).map((c) => c.id));
    const secondaryIntraTargets = (intraChildrenEdges.get(node.id) ?? [])
      .filter((e) => !directTreeKids.has(e.downstreamId))
      .map((e) => {
        const t = nodeMap.get(e.downstreamId);
        return t ? { id: t.id, title: t.title } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    ordered.push({
      node,
      depth,
      parentNode: pNode,
      parentEdge: pEdge,
      isLastSibling,
      intraDescendantCount: descendantCount.get(node.id) ?? 0,
      totalDownstreamCount: globalDownCount.get(node.id) ?? 0,
      otherUpstreamSources: otherUp,
      secondaryIntraTargets,
    });

    const kids = childrenByParent.get(node.id) ?? [];
    kids.forEach((child, idx) => {
      walk(child, depth + 1, idx === kids.length - 1);
    });
  }

  roots.forEach((root, idx) => {
    walk(root, 0, idx === roots.length - 1);
  });

  return ordered;
}

export type LineageNeighborhood = {
  focusId: string;
  upstreamIds: Set<string>;
  downstreamIds: Set<string>;
  activeNodeIds: Set<string>;
  activeEdgeIds: Set<string>;
  directUpstreamEdges: DataMapEdge[];
  directDownstreamEdges: DataMapEdge[];
};

/** Compute full multi-hop upstream & downstream lineage around a focused dataset. */
export function computeLineageNeighborhood(
  graph: DataMapGraph,
  focusId: string,
  allowedKinds?: ReadonlySet<DataMapEdgeKind>,
): LineageNeighborhood {
  const usableEdges = allowedKinds
    ? graph.edges.filter((e) => allowedKinds.has(e.kind))
    : graph.edges;

  const upstreamIds = new Set<string>();
  const downstreamIds = new Set<string>();
  const activeEdgeIds = new Set<string>();

  const upQueue = [focusId];
  const seenUp = new Set<string>([focusId]);
  while (upQueue.length > 0) {
    const curr = upQueue.shift()!;
    for (const edge of usableEdges) {
      if (edge.downstreamId === curr) {
        activeEdgeIds.add(edge.id);
        if (!seenUp.has(edge.upstreamId)) {
          seenUp.add(edge.upstreamId);
          upstreamIds.add(edge.upstreamId);
          upQueue.push(edge.upstreamId);
        }
      }
    }
  }

  const downQueue = [focusId];
  const seenDown = new Set<string>([focusId]);
  while (downQueue.length > 0) {
    const curr = downQueue.shift()!;
    for (const edge of usableEdges) {
      if (edge.upstreamId === curr) {
        activeEdgeIds.add(edge.id);
        if (!seenDown.has(edge.downstreamId)) {
          seenDown.add(edge.downstreamId);
          downstreamIds.add(edge.downstreamId);
          downQueue.push(edge.downstreamId);
        }
      }
    }
  }

  const activeNodeIds = new Set<string>([focusId, ...upstreamIds, ...downstreamIds]);
  return {
    focusId,
    upstreamIds,
    downstreamIds,
    activeNodeIds,
    activeEdgeIds,
    directUpstreamEdges: usableEdges.filter((e) => e.downstreamId === focusId),
    directDownstreamEdges: usableEdges.filter((e) => e.upstreamId === focusId),
  };
}

export type EdgeTransitionOption = {
  id: string;
  label: string;
  count: number;
};

/** Derive transition filter options dynamically from actual edges in the graph. */
export function extractEdgeTransitions(edges: readonly DataMapEdge[]): EdgeTransitionOption[] {
  const crossPairs = new Map<string, { from: LayerId; to: LayerId; count: number }>();
  let crossCount = 0;
  let intraCount = 0;

  for (const edge of edges) {
    if (edge.fromLayer === edge.toLayer) {
      intraCount += 1;
      continue;
    }
    crossCount += 1;
    const key = `${edge.fromLayer}->${edge.toLayer}`;
    const existing = crossPairs.get(key);
    if (existing) existing.count += 1;
    else crossPairs.set(key, { from: edge.fromLayer, to: edge.toLayer, count: 1 });
  }

  const orderedPairs = [...crossPairs.entries()]
    .sort(([, a], [, b]) => {
      const fromDiff = LAYER_ORDER.indexOf(a.from) - LAYER_ORDER.indexOf(b.from);
      if (fromDiff !== 0) return fromDiff;
      return LAYER_ORDER.indexOf(a.to) - LAYER_ORDER.indexOf(b.to);
    })
    .map(([id, info]) => ({
      id,
      label: `${LAYER_META[info.from].code} → ${LAYER_META[info.to].code}`,
      count: info.count,
    }));

  const options: EdgeTransitionOption[] = [
    { id: 'all', label: 'All transitions', count: edges.length },
  ];
  if (crossCount > 0 && intraCount > 0) {
    options.push({ id: 'cross', label: 'Cross-layer only', count: crossCount });
  }
  options.push(...orderedPairs);
  if (intraCount > 0) {
    options.push({ id: 'intra', label: 'Within same layer', count: intraCount });
  }
  return options;
}
