import type {
  CatalogConcept,
  CatalogDataset,
  CatalogRecipe,
  CatalogRelationship,
  CatalogSnapshot,
} from '../domain/types';
import { datasetIntroduction, datasetRecordAccess } from './content';
import { titleOf } from './display';

export const LAYER_ORDER = ['original', 'source', 'linked', 'answers'] as const;
export type LayerId = (typeof LAYER_ORDER)[number];

export type LayerMeta = {
  id: LayerId;
  code: 'L0' | 'L1' | 'L2' | 'L3';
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
    rule: 'Bytes & custody receipts only',
    summary: 'Files exactly as publishers served them, cryptographic digests, and capture receipts.',
  },
  source: {
    id: 'source',
    code: 'L1',
    shortLabel: 'L1 Source',
    title: 'Publisher source tables',
    rule: 'Normalize within one source · no cross-publisher joins',
    summary: 'One table per publisher record type, keeping raw publisher text beside parsed values.',
  },
  linked: {
    id: 'linked',
    code: 'L2',
    shortLabel: 'L2 Linked',
    title: 'Cross-source linked entities',
    rule: 'Entity resolution, citations & bridges',
    summary: 'The same bill, rule, meeting, person, or organization connected across publishers.',
  },
  answers: {
    id: 'answers',
    code: 'L3',
    shortLabel: 'L3 Answers',
    title: 'Question-oriented views & recipes',
    rule: 'Rollups & parameterized SQL for named questions',
    summary: 'Consumer-aligned summaries, coverage rollups, and saved analytical queries.',
  },
};

export function isLayerId(value: string | null | undefined): value is LayerId {
  return Boolean(value && (LAYER_ORDER as readonly string[]).includes(value));
}

function normalizeDatasetRef(ref: string): string {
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

/**
 * Determine which architectural stratum (L0–L3) a dataset belongs to.
 * Uses explicit multi-layer namespace prefixes (`original/`, `source/`, `linked/`, `answers/`)
 * when present, and falls back deterministically to DDK role/derivation topology for flat catalogs.
 */
export function datasetLayer(snapshot: CatalogSnapshot, dataset: CatalogDataset): LayerId {
  const prefix = dataset.alias.includes('/') ? dataset.alias.split('/', 1)[0] : '';
  if (isLayerId(prefix)) {
    return prefix;
  }
  if (dataset.role === 'original') return 'original';
  if (dataset.role === 'source_record') return 'source';
  if (dataset.role === 'evidence') {
    return dataset.origin === 'publisher' ? 'original' : 'linked';
  }
  // For derived tables in a flat catalog, check whether downstream recipes/productions read it
  const fedDownstream =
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
    snapshot.catalog.productions.some(
      (p) =>
        p.inputs.includes(dataset.alias) &&
        p.outputs.some((out) => out !== dataset.alias && out !== dataset.id),
    );
  return fedDownstream ? 'linked' : 'answers';
}

function humanizeSlug(slug: string): string {
  const cleaned = slug
    .replace(/-product$/i, '')
    .replace(/^(original|source|linked|answers)[-/]/i, '')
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
  fieldCount: number;
  primaryKeys: string[];
  accessState: string;
  concepts: string[];
  dataset: CatalogDataset;
};

export type DataMapEdgeKind = 'relationship' | 'recipe';

export type DataMapEdge = {
  id: string;
  kind: DataMapEdgeKind;
  fromId: string;
  toId: string;
  /** Ordered left-to-right flow endpoint (upstream lower layer -> downstream higher layer). */
  upstreamId: string;
  downstreamId: string;
  fromLayer: LayerId;
  toLayer: LayerId;
  sourceFields: string;
  targetFields: string;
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
  edges: DataMapEdge[];
  concepts: DataMapConceptSummary[];
  externalRelationships: {
    id: string;
    sourceDatasetId: string;
    externalTarget: string;
    meaning: string;
  }[];
};

function resolveDatasetNode(
  ref: string,
  byId: Map<string, DataMapNode>,
  byAlias: Map<string, DataMapNode>,
): DataMapNode | undefined {
  const norm = normalizeDatasetRef(ref);
  return byId.get(ref) ?? byAlias.get(ref) ?? byAlias.get(norm);
}

export function buildDataMapGraph(snapshot: CatalogSnapshot): DataMapGraph {
  const nodeById = new Map<string, DataMapNode>();
  const nodeByAlias = new Map<string, DataMapNode>();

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

  const nodes: DataMapNode[] = snapshot.catalog.datasets.map((ds) => {
    const layer = datasetLayer(snapshot, ds);
    const family = datasetFamily(snapshot, ds);
    const intro = datasetIntroduction(snapshot, ds);
    const def = snapshot.definitions?.[ds.alias];
    const props = def?.properties ?? [];
    const pks = props
      .filter((p) => p.primaryKey === true)
      .map((p) => p.name);
    const shortAlias = ds.alias.includes('/') ? ds.alias.split('/').slice(1).join('/') : ds.alias;
    const concepts = [...(conceptMap.get(ds.alias) ?? conceptMap.get(ds.id) ?? [])];
    const node: DataMapNode = {
      id: ds.id,
      alias: ds.alias,
      shortAlias,
      title: titleOf(ds),
      purpose: intro.purpose,
      rowMeaning: intro.rowMeaning,
      layer,
      familyId: family.id,
      familyLabel: family.label,
      origin: ds.origin,
      role: ds.role,
      fieldCount: props.length,
      primaryKeys: pks,
      accessState: datasetRecordAccess(snapshot, ds).state,
      concepts,
      dataset: ds,
    };
    nodeById.set(ds.id, node);
    nodeByAlias.set(ds.alias, node);
    nodeByAlias.set(shortAlias, node);
    return node;
  });

  const byLayer: Record<LayerId, DataMapNode[]> = {
    original: [],
    source: [],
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

  const familyCounts = new Map<string, { id: string; label: string; count: number }>();
  for (const node of byLayer.source) {
    const existing = familyCounts.get(node.familyId);
    if (existing) existing.count += 1;
    else familyCounts.set(node.familyId, { id: node.familyId, label: node.familyLabel, count: 1 });
  }
  const familiesInSource = [...familyCounts.values()].sort(
    (a, b) => b.count - a.count || a.label.localeCompare(b.label),
  );

  const edges: DataMapEdge[] = [];
  const externalRelationships: DataMapGraph['externalRelationships'] = [];
  const layerRank = (l: LayerId) => LAYER_ORDER.indexOf(l);

  for (const rel of snapshot.catalog.relationships) {
    const srcNode = resolveDatasetNode(rel.source.dataset, nodeById, nodeByAlias);
    if (!srcNode) continue;
    if ('external' in rel.target && rel.target.external) {
      externalRelationships.push({
        id: rel.id,
        sourceDatasetId: srcNode.id,
        externalTarget: rel.target.externalDataset
          ? `${rel.target.external}:${rel.target.externalDataset}`
          : rel.target.external,
        meaning: rel.meaning,
      });
      continue;
    }
    if ('catalog' in rel.target && rel.target.catalog) {
      externalRelationships.push({
        id: rel.id,
        sourceDatasetId: srcNode.id,
        externalTarget: `${rel.target.catalog}:${rel.target.dataset}`,
        meaning: rel.meaning,
      });
      continue;
    }
    if (!('dataset' in rel.target) || !rel.target.dataset) continue;
    const tgtNode = resolveDatasetNode(rel.target.dataset, nodeById, nodeByAlias);
    if (!tgtNode || tgtNode.id === srcNode.id) continue;

    // In DDK, foreign keys often point from a higher/child table (e.g. linked/rulemakings or comments)
    // to a lower/parent table (e.g. source/regulations-dockets). Normalize left-to-right dataflow
    // so upstream is the lower stratum (or parent target when in the same stratum).
    const srcRank = layerRank(srcNode.layer);
    const tgtRank = layerRank(tgtNode.layer);
    const targetIsUpstream = tgtRank < srcRank || (tgtRank === srcRank && rel.cardinality === 'many_to_one');
    const upstream = targetIsUpstream ? tgtNode : srcNode;
    const downstream = targetIsUpstream ? srcNode : tgtNode;

    edges.push({
      id: rel.id,
      kind: 'relationship',
      fromId: srcNode.id,
      toId: tgtNode.id,
      upstreamId: upstream.id,
      downstreamId: downstream.id,
      fromLayer: upstream.layer,
      toLayer: downstream.layer,
      sourceFields: formatKeyTuple(rel.source.paths),
      targetFields: formatKeyTuple(rel.target.paths),
      cardinality: rel.cardinality,
      match: rel.match,
      meaning: rel.meaning,
      relationship: rel,
    });
  }

  // Add SQL recipe derivation edges (inputs -> resultDataset) when not self-loops
  const seenPairs = new Set(edges.map((e) => `${e.upstreamId}->${e.downstreamId}`));
  for (const recipe of snapshot.catalog.recipes) {
    if (!recipe.resultDataset) continue;
    const outNode = resolveDatasetNode(recipe.resultDataset, nodeById, nodeByAlias);
    if (!outNode) continue;
    for (const [paramAlias, inp] of Object.entries(recipe.inputs)) {
      if (typeof inp !== 'string') continue;
      const inNode = resolveDatasetNode(inp, nodeById, nodeByAlias);
      if (!inNode || inNode.id === outNode.id) continue;
      const pairKey = `${inNode.id}->${outNode.id}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      edges.push({
        id: `recipe:${recipe.id}:${paramAlias}`,
        kind: 'recipe',
        fromId: inNode.id,
        toId: outNode.id,
        upstreamId: inNode.id,
        downstreamId: outNode.id,
        fromLayer: inNode.layer,
        toLayer: outNode.layer,
        sourceFields: paramAlias,
        targetFields: outNode.shortAlias,
        cardinality: 'sql_derivation',
        match: recipe.dialect,
        meaning: recipe.title || `Derived by SQL recipe (${recipe.sql})`,
        recipeId: recipe.id,
        recipe,
      });
    }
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
    edges,
    concepts,
    externalRelationships,
  };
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

  // Walk upstream (inputs / lower-layer parents)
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

  // Walk downstream (dependents / higher-layer views)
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
