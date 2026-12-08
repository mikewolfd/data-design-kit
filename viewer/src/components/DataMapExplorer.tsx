import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import type { CatalogSnapshot, ReadRequest, ReadResult } from '../domain/types';
import { request } from '../lib/client';
import { releaseFor, selectedVersion, textValue, versionsOf } from '../lib/display';
import { getSnapshotIndex } from '../lib/snapshot-index';
import {
  LAYER_META,
  LAYER_ORDER,
  arrangeHierarchicalGroup,
  buildDataMapGraph,
  computeLineageNeighborhood,
  extractEdgeTransitions,
  formatSampleValue,
  type DataMapEdge,
  type DataMapEdgeKind,
  type DataMapNode,
  type HierarchicalNodeItem,
  type LayerId,
} from '../lib/layers';
import { DataMapInspector } from './datamap/DataMapInspector';
import { DataMapToolbar } from './datamap/DataMapToolbar';
import { LayerPill } from './datamap/LayerPill';
import { RadialDataMap } from './datamap/RadialDataMap';

export { LayerPill };

type SvgCurve = {
  id: string;
  edge: DataMapEdge;
  d: string;
  kind: DataMapEdgeKind;
  state: 'active-upstream' | 'active-downstream' | 'active-concept' | 'secondary' | 'dimmed' | 'normal';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  arrowDir: 'right' | 'left';
};

type ScopeMode = 'focused' | 'full';
type LayoutMode = 'radial' | 'lanes';
type InspectorTab = 'lineage' | 'schema';

const DEFAULT_SHELF_LIMIT = 14;
const EGO_DEFAULT_THRESHOLD = 18;
const RADIAL_FULL_LIMIT = 24;
const CONCEPT_PREVIEW_LIMIT = 12;

function roundedOrthogonalPath(pts: [number, number][], radius: number): string {
  if (pts.length < 2) return '';
  let d = `M ${pts[0]![0].toFixed(1)} ${pts[0]![1].toFixed(1)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1]!;
    const curr = pts[i]!;
    const next = pts[i + 1]!;
    const v1x = curr[0] - prev[0];
    const v1y = curr[1] - prev[1];
    const v2x = next[0] - curr[0];
    const v2y = next[1] - curr[1];
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 < 0.5 || len2 < 0.5) {
      d += ` L ${curr[0].toFixed(1)} ${curr[1].toFixed(1)}`;
      continue;
    }
    const r = Math.min(radius, len1 * 0.48, len2 * 0.48);
    const p1x = curr[0] - (v1x / len1) * r;
    const p1y = curr[1] - (v1y / len1) * r;
    const p2x = curr[0] + (v2x / len2) * r;
    const p2y = curr[1] + (v2y / len2) * r;
    d += ` L ${p1x.toFixed(1)} ${p1y.toFixed(1)} Q ${curr[0].toFixed(1)} ${curr[1].toFixed(1)} ${p2x.toFixed(1)} ${p2y.toFixed(1)}`;
  }
  const last = pts[pts.length - 1]!;
  d += ` L ${last[0].toFixed(1)} ${last[1].toFixed(1)}`;
  return d;
}

function laneArrowPoints(tipX: number, tipY: number, dir: 'right' | 'left', size: number): string {
  const h = size * 0.6;
  if (dir === 'right') {
    return `${tipX.toFixed(1)},${tipY.toFixed(1)} ${(tipX - size).toFixed(1)},${(tipY - h).toFixed(1)} ${(tipX - size).toFixed(1)},${(tipY + h).toFixed(1)}`;
  }
  return `${tipX.toFixed(1)},${tipY.toFixed(1)} ${(tipX + size).toFixed(1)},${(tipY - h).toFixed(1)} ${(tipX + size).toFixed(1)},${(tipY + h).toFixed(1)}`;
}

export function DataMapExplorer({
  snapshot,
  initialDatasetId,
  initialLayoutMode = 'radial',
  activeLayerFilter,
  onSelectLayerFilter,
  onOpenDataset,
  onFocusDataset,
}: {
  snapshot: CatalogSnapshot;
  initialDatasetId?: string;
  initialLayoutMode?: LayoutMode;
  activeLayerFilter: LayerId | '';
  onSelectLayerFilter: (layer: LayerId | '') => void;
  onOpenDataset: (datasetId: string, tab?: 'Overview' | 'Data' | 'Connections') => void;
  onFocusDataset?: (datasetId: string) => void;
}) {
  const graph = useMemo(() => buildDataMapGraph(snapshot), [snapshot]);

  const { degreeById, crossLayerDegreeById } = useMemo(() => {
    const total = new Map<string, number>();
    const cross = new Map<string, number>();
    for (const e of graph.edges) {
      total.set(e.upstreamId, (total.get(e.upstreamId) ?? 0) + 1);
      total.set(e.downstreamId, (total.get(e.downstreamId) ?? 0) + 1);
      if (e.fromLayer !== e.toLayer) {
        cross.set(e.upstreamId, (cross.get(e.upstreamId) ?? 0) + 1);
        cross.set(e.downstreamId, (cross.get(e.downstreamId) ?? 0) + 1);
      }
    }
    return { degreeById: total, crossLayerDegreeById: cross };
  }, [graph]);

  const defaultFocusId = useMemo(() => {
    if (initialDatasetId && graph.nodeById.has(initialDatasetId)) return initialDatasetId;
    const ranked = [...graph.nodes].sort((a, b) => {
      const crossDiff = (crossLayerDegreeById.get(b.id) ?? 0) - (crossLayerDegreeById.get(a.id) ?? 0);
      if (crossDiff !== 0) return crossDiff;
      const degDiff = (degreeById.get(b.id) ?? 0) - (degreeById.get(a.id) ?? 0);
      if (degDiff !== 0) return degDiff;
      return LAYER_ORDER.indexOf(a.layer) - LAYER_ORDER.indexOf(b.layer);
    });
    return ranked[0]?.id ?? '';
  }, [graph, crossLayerDegreeById, degreeById, initialDatasetId]);

  const [focusedId, setFocusedId] = useState<string>(defaultFocusId);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(initialLayoutMode);
  const [show2Hop, setShow2Hop] = useState(true);
  const [hoveredEdge, setHoveredEdge] = useState<DataMapEdge | null>(null);
  const [scopeMode, setScopeMode] = useState<ScopeMode>(() =>
    graph.nodes.length > EGO_DEFAULT_THRESHOLD ? 'focused' : 'full',
  );
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('lineage');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [showAllConcepts, setShowAllConcepts] = useState(false);
  const [query, setQuery] = useState('');
  const [columnFilter, setColumnFilter] = useState('');
  const [selectedFamily, setSelectedFamily] = useState('');
  const [selectedConcept, setSelectedConcept] = useState('');
  const [selectedAssurance, setSelectedAssurance] = useState('');
  const [showRelationships, setShowRelationships] = useState(true);
  const [showRecipes, setShowRecipes] = useState(true);
  const [expandedShelves, setExpandedShelves] = useState<Record<string, boolean>>({});
  const [collapsedShelves, setCollapsedShelves] = useState<Record<string, boolean>>({});
  const [ledgerTransition, setLedgerTransition] = useState<string>('all');
  const [ledgerScope, setLedgerScope] = useState<'focused' | 'all'>('focused');
  const [ledgerLimit, setLedgerLimit] = useState(50);
  const [selectionAnnouncement, setSelectionAnnouncement] = useState('');

  const uid = useId();
  const filtersPanelId = `${uid}-filters`;
  const tabLineageId = `${uid}-tab-lineage`;
  const tabSchemaId = `${uid}-tab-schema`;
  const panelLineageId = `${uid}-panel-lineage`;
  const panelSchemaId = `${uid}-panel-schema`;
  const tabLineageRef = useRef<HTMLButtonElement>(null);
  const tabSchemaRef = useRef<HTMLButtonElement>(null);

  // Cache live connected Parquet sample rows keyed by `${catalogSha256}:${datasetId}`
  const [liveSamples, setLiveSamples] = useState<
    Record<string, { rows: Record<string, string>[]; total?: number; loading?: boolean }>
  >({});

  // Reset local filter/view state cleanly when switching catalogs
  const catalogIdentityKey = `${snapshot.id}:${snapshot.identity.catalogSha256}`;
  const prevCatalogRef = useRef(catalogIdentityKey);
  useEffect(() => {
    if (prevCatalogRef.current === catalogIdentityKey) return;
    prevCatalogRef.current = catalogIdentityKey;
    setFocusedId(defaultFocusId);
    setLayoutMode('radial');
    setShow2Hop(true);
    setHoveredEdge(null);
    setScopeMode(graph.nodes.length > EGO_DEFAULT_THRESHOLD ? 'focused' : 'full');
    setInspectorTab('lineage');
    setFiltersOpen(false);
    setShowAllConcepts(false);
    setQuery('');
    setColumnFilter('');
    setSelectedFamily('');
    setSelectedConcept('');
    setSelectedAssurance('');
    setShowRelationships(true);
    setShowRecipes(true);
    setExpandedShelves({});
    setCollapsedShelves({});
    setLedgerTransition('all');
    setLedgerScope('focused');
    setLedgerLimit(50);
    setSelectionAnnouncement('');
  }, [catalogIdentityKey, defaultFocusId, graph.nodes.length]);

  useEffect(() => {
    if (initialDatasetId && graph.nodeById.has(initialDatasetId)) {
      setFocusedId((prev) => (prev === initialDatasetId ? prev : initialDatasetId));
    }
  }, [initialDatasetId, graph]);

  useEffect(() => {
    if (focusedId && graph.nodeById.has(focusedId)) return;
    setFocusedId(defaultFocusId);
  }, [defaultFocusId, focusedId, graph]);

  useEffect(() => {
    setColumnFilter('');
    setHoveredEdge(null);
  }, [focusedId]);

  // Fetch up to 4 live sample rows when focusing a connected dataset (`accessState === 'available'`)
  useEffect(() => {
    if (!focusedId || !snapshot.capabilities.read) return;
    const node = graph.nodeById.get(focusedId);
    if (!node || node.accessState !== 'available') return;
    if (
      snapshot.capabilities.readDatasetIds &&
      !snapshot.capabilities.readDatasetIds.includes(node.id)
    ) {
      return;
    }
    const cacheKey = `${snapshot.identity.catalogSha256}:${node.id}`;
    if (liveSamples[cacheKey]) return;

    const versions = versionsOf(snapshot, node.dataset);
    const ver = selectedVersion(snapshot, node.dataset) ?? versions[0];
    if (!ver) return;
    const rep = (getSnapshotIndex(snapshot).repsByVersion.get(ver.id) ?? []).find(
      (r) => r.availability === 'available',
    );
    if (!rep) return;

    const abort = new AbortController();
    setLiveSamples((prev) => ({ ...prev, [cacheKey]: { rows: [], loading: true } }));
    const body: ReadRequest = {
      catalogId: snapshot.id,
      catalogSha256: snapshot.identity.catalogSha256,
      datasetId: node.id,
      versionId: ver.id,
      representationId: rep.id,
      releaseId: releaseFor(snapshot, ver.id)?.id,
      limit: 4,
    };
    request<ReadResult>('/api/read', abort.signal, body)
      .then((res) => {
        if (abort.signal.aborted) return;
        if (res.status === 'ok' && Array.isArray(res.rows)) {
          const formattedRows = res.rows.map((r) => {
            const out: Record<string, string> = {};
            for (const [k, v] of Object.entries(r)) {
              out[k] = formatSampleValue(textValue(v), 48);
            }
            return out;
          });
          setLiveSamples((prev) => ({
            ...prev,
            [cacheKey]: { rows: formattedRows, total: res.total, loading: false },
          }));
        } else {
          setLiveSamples((prev) => ({ ...prev, [cacheKey]: { rows: [], loading: false } }));
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) {
          setLiveSamples((prev) => ({ ...prev, [cacheKey]: { rows: [], loading: false } }));
        }
      });
    return () => abort.abort();
  }, [focusedId, graph, liveSamples, snapshot]);

  const populatedLayers = useMemo(() => {
    const nonEmpty = LAYER_ORDER.filter((layer) => graph.byLayer[layer].length > 0);
    return nonEmpty.length > 0 ? nonEmpty : [...LAYER_ORDER];
  }, [graph.byLayer]);

  const layerRangeLabel = useMemo(
    () =>
      populatedLayers.length === LAYER_ORDER.length
        ? 'L0–L4'
        : populatedLayers.map((layer) => LAYER_META[layer].code).join(' · '),
    [populatedLayers],
  );

  const allowedKinds = useMemo(() => {
    const s = new Set<DataMapEdgeKind>();
    if (showRelationships) s.add('relationship');
    if (showRecipes) s.add('recipe');
    return s;
  }, [showRelationships, showRecipes]);

  const lineage = useMemo(
    () => (focusedId ? computeLineageNeighborhood(graph, focusedId, allowedKinds) : undefined),
    [graph, focusedId, allowedKinds],
  );

  // Only surface concepts shared across 2+ tables as cross-layer map lenses
  const sharedConcepts = useMemo(
    () => graph.concepts.filter((c) => c.datasetIds.length >= 2),
    [graph.concepts],
  );

  const activeConceptObj = useMemo(
    () => graph.concepts.find((c) => c.urn === selectedConcept),
    [graph.concepts, selectedConcept],
  );
  const conceptNodeIds = useMemo(
    () => new Set(activeConceptObj?.datasetIds ?? []),
    [activeConceptObj],
  );

  const familyOptions = useMemo(() => {
    const merged = new Map<string, { id: string; label: string; count: number }>();
    for (const fam of [...graph.familiesInSource, ...graph.familiesInExtracted]) {
      const existing = merged.get(fam.id);
      if (existing) existing.count += fam.count;
      else merged.set(fam.id, { ...fam });
    }
    return [...merged.values()].sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label),
    );
  }, [graph.familiesInExtracted, graph.familiesInSource]);

  const assuranceOptions = useMemo(() => {
    const counts = {
      publisher: 0,
      rule: 0,
      model: 0,
      third_party: 0,
      human: 0,
      evidence: 0,
      peer: 0,
    };
    for (const n of graph.nodes) {
      if (n.origin === 'publisher') counts.publisher++;
      else if (n.origin === 'rule') counts.rule++;
      else if (n.origin === 'model') counts.model++;
      else if (n.origin === 'third_party') counts.third_party++;
      else if (n.origin === 'human') counts.human++;
      if (n.role === 'evidence') counts.evidence++;
      if (n.peerBridges.length > 0) counts.peer++;
    }
    const opts: { id: string; label: string; count: number }[] = [
      { id: 'publisher', label: 'Publisher', count: counts.publisher },
      { id: 'rule', label: 'Rule / SQL', count: counts.rule },
      { id: 'model', label: 'Model / LLM', count: counts.model },
      { id: 'third_party', label: '3rd-party', count: counts.third_party },
      { id: 'human', label: 'Human override', count: counts.human },
      { id: 'evidence', label: 'Evidence / audit', count: counts.evidence },
      { id: 'peer', label: '↔ Peer bridges', count: counts.peer },
    ];
    return opts.filter((o) => o.count > 0);
  }, [graph.nodes]);

  const normalizedQuery = query.trim().toLowerCase();
  const nodeMatchesQuery = useCallback(
    (node: DataMapNode): boolean => {
      if (!normalizedQuery) return true;
      return (
        node.title.toLowerCase().includes(normalizedQuery) ||
        node.alias.toLowerCase().includes(normalizedQuery) ||
        (node.purpose?.toLowerCase().includes(normalizedQuery) ?? false) ||
        node.columns.some((c) => c.name.toLowerCase().includes(normalizedQuery)) ||
        node.familyLabel.toLowerCase().includes(normalizedQuery)
      );
    },
    [normalizedQuery],
  );

  const assuranceMatchesNode = useCallback(
    (node: DataMapNode): boolean => {
      if (!selectedAssurance) return true;
      if (selectedAssurance === 'evidence') return node.role === 'evidence';
      if (selectedAssurance === 'peer') return node.peerBridges.length > 0;
      return node.origin === selectedAssurance;
    },
    [selectedAssurance],
  );

  // Strict AND-composition across every active map filter
  const nodeMatchesNonQueryFilters = useCallback(
    (node: DataMapNode): boolean => {
      if (selectedFamily && node.familyId !== selectedFamily) return false;
      if (selectedConcept && !conceptNodeIds.has(node.id)) return false;
      if (selectedAssurance && !assuranceMatchesNode(node)) return false;
      if (activeLayerFilter && node.layer !== activeLayerFilter) return false;
      return true;
    },
    [activeLayerFilter, assuranceMatchesNode, conceptNodeIds, selectedAssurance, selectedConcept, selectedFamily],
  );

  const nodeMatchesAllFilters = useCallback(
    (node: DataMapNode): boolean => {
      if (!nodeMatchesQuery(node)) return false;
      return nodeMatchesNonQueryFilters(node);
    },
    [nodeMatchesNonQueryFilters, nodeMatchesQuery],
  );

  const hasDiscoveryFilter = Boolean(
    normalizedQuery || selectedFamily || selectedConcept || selectedAssurance || activeLayerFilter,
  );

  const activeFilterCount =
    (selectedFamily ? 1 : 0) +
    (selectedConcept ? 1 : 0) +
    (selectedAssurance ? 1 : 0) +
    (activeLayerFilter ? 1 : 0) +
    (!showRelationships || (graph.edges.some((e) => e.kind === 'recipe') && !showRecipes) ? 1 : 0);

  const isNodeVisibleOnCanvas = useCallback(
    (node: DataMapNode): boolean => {
      if (scopeMode === 'focused') {
        if (hasDiscoveryFilter) return nodeMatchesAllFilters(node);
        if (!lineage) return node.id === focusedId;
        if (show2Hop) return lineage.twoHopNodeIds.has(node.id);
        return (
          node.id === focusedId ||
          lineage.directUpstreamIds.has(node.id) ||
          lineage.directDownstreamIds.has(node.id)
        );
      }
      // Full map hides query/family non-matches inside shelves, dims other lenses
      if (!nodeMatchesQuery(node)) return false;
      return true;
    },
    [focusedId, hasDiscoveryFilter, lineage, nodeMatchesAllFilters, nodeMatchesQuery, scopeMode, show2Hop],
  );

  // Hierarchical arrangement across all 5 layers (L0 -> L4)
  const hierarchicalByLayer = useMemo(() => {
    return {
      original: arrangeHierarchicalGroup(graph.byLayer.original.filter(isNodeVisibleOnCanvas), graph),
      source: arrangeHierarchicalGroup(graph.byLayer.source.filter(isNodeVisibleOnCanvas), graph),
      extracted: arrangeHierarchicalGroup(graph.byLayer.extracted.filter(isNodeVisibleOnCanvas), graph),
      linked: arrangeHierarchicalGroup(graph.byLayer.linked.filter(isNodeVisibleOnCanvas), graph),
      answers: arrangeHierarchicalGroup(graph.byLayer.answers.filter(isNodeVisibleOnCanvas), graph),
    };
  }, [graph, isNodeVisibleOnCanvas]);

  // Group multi-product L1 Source and L2 Extracted nodes into ODPS Family shelves
  const buildShelves = useCallback(
    (layerNodes: DataMapNode[]) => {
      const groups = new Map<string, { id: string; label: string; nodes: DataMapNode[] }>();
      for (const node of layerNodes) {
        if (selectedFamily && node.familyId !== selectedFamily) continue;
        if (!isNodeVisibleOnCanvas(node)) continue;
        const g = groups.get(node.familyId) ?? {
          id: node.familyId,
          label: node.familyLabel,
          nodes: [],
        };
        g.nodes.push(node);
        groups.set(node.familyId, g);
      }
      return [...groups.values()]
        .map((g) => ({
          id: g.id,
          label: g.label,
          items: arrangeHierarchicalGroup(g.nodes, graph),
        }))
        .sort((a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label));
    },
    [graph, isNodeVisibleOnCanvas, selectedFamily],
  );

  const sourceShelves = useMemo(
    () => buildShelves(graph.byLayer.source),
    [buildShelves, graph.byLayer.source],
  );
  const extractedShelves = useMemo(
    () => buildShelves(graph.byLayer.extracted),
    [buildShelves, graph.byLayer.extracted],
  );

  const visibleCanvasCount = useMemo(() => {
    const sourceCount =
      graph.familiesInSource.length > 1
        ? sourceShelves.reduce((acc, s) => acc + s.items.length, 0)
        : hierarchicalByLayer.source.length;
    const extractedCount =
      graph.familiesInExtracted.length > 1
        ? extractedShelves.reduce((acc, s) => acc + s.items.length, 0)
        : hierarchicalByLayer.extracted.length;
    return (
      hierarchicalByLayer.original.length +
      sourceCount +
      extractedCount +
      hierarchicalByLayer.linked.length +
      hierarchicalByLayer.answers.length
    );
  }, [
    extractedShelves,
    graph.familiesInExtracted.length,
    graph.familiesInSource.length,
    hierarchicalByLayer,
    sourceShelves,
  ]);

  // Quick lookup of each node's hierarchical metadata for the Inspector panel
  const hierarchyItemById = useMemo(() => {
    const map = new Map<string, HierarchicalNodeItem>();
    for (const layer of LAYER_ORDER) {
      if (layer === 'source' && graph.familiesInSource.length > 1) {
        for (const shelf of sourceShelves) {
          for (const item of shelf.items) map.set(item.node.id, item);
        }
      } else if (layer === 'extracted' && graph.familiesInExtracted.length > 1) {
        for (const shelf of extractedShelves) {
          for (const item of shelf.items) map.set(item.node.id, item);
        }
      } else {
        for (const item of hierarchicalByLayer[layer]) map.set(item.node.id, item);
      }
    }
    return map;
  }, [
    extractedShelves,
    graph.familiesInExtracted.length,
    graph.familiesInSource.length,
    hierarchicalByLayer,
    sourceShelves,
  ]);

  // Measure DOM anchors to render live directional Bezier curves across L0 -> L1 -> L2 -> L3 -> L4
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const nodeElementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const shelfElementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const [curves, setCurves] = useState<SvgCurve[]>([]);

  const setNodeRef = useCallback((id: string, el: HTMLElement | null) => {
    if (el) nodeElementsRef.current.set(id, el);
    else nodeElementsRef.current.delete(id);
  }, []);

  const setShelfRef = useCallback((id: string, el: HTMLElement | null) => {
    if (el) shelfElementsRef.current.set(id, el);
    else shelfElementsRef.current.delete(id);
  }, []);

  const selectNode = useCallback(
    (id: string, reveal: boolean, scrollCanvasIntoView = false) => {
      setFocusedId(id);
      onFocusDataset?.(id);
      const target = graph.nodeById.get(id);
      if (target) {
        setSelectionAnnouncement(
          `Selected ${target.title}, ${LAYER_META[target.layer].shortLabel}.`,
        );
      }
      if (reveal && typeof window !== 'undefined') {
        window.requestAnimationFrame(() => {
          if (scrollCanvasIntoView) {
            scrollContainerRef.current?.scrollIntoView({
              block: 'nearest',
              behavior: 'smooth',
            });
          }
          nodeElementsRef.current.get(id)?.scrollIntoView({
            block: 'nearest',
            inline: 'nearest',
            behavior: 'smooth',
          });
        });
      }
    },
    [graph.nodeById, onFocusDataset],
  );

  const focusedNode = focusedId ? graph.nodeById.get(focusedId) : undefined;
  const focusedHierarchy = focusedId ? hierarchyItemById.get(focusedId) : undefined;
  const focusedLiveCache = focusedNode
    ? liveSamples[`${snapshot.identity.catalogSha256}:${focusedNode.id}`]
    : undefined;

  const effectiveLayout: LayoutMode = useMemo(() => {
    if (layoutMode === 'lanes') return 'lanes';
    if (!focusedNode) return 'lanes';
    if (hasDiscoveryFilter) return 'lanes';
    if (scopeMode === 'full' && graph.nodes.length > RADIAL_FULL_LIMIT) return 'lanes';
    return 'radial';
  }, [focusedNode, graph.nodes.length, hasDiscoveryFilter, layoutMode, scopeMode]);

  const canToggle2Hop =
    scopeMode === 'focused' && !hasDiscoveryFilter && Boolean(lineage && lineage.secondHopIds.size > 0);

  const visibleCountByLayer = useMemo(() => {
    const counts: Record<LayerId, number> = {
      original: hierarchicalByLayer.original.length,
      source:
        graph.familiesInSource.length > 1
          ? sourceShelves.reduce((acc, s) => acc + s.items.length, 0)
          : hierarchicalByLayer.source.length,
      extracted:
        graph.familiesInExtracted.length > 1
          ? extractedShelves.reduce((acc, s) => acc + s.items.length, 0)
          : hierarchicalByLayer.extracted.length,
      linked: hierarchicalByLayer.linked.length,
      answers: hierarchicalByLayer.answers.length,
    };
    return counts;
  }, [
    extractedShelves,
    graph.familiesInExtracted.length,
    graph.familiesInSource.length,
    hierarchicalByLayer,
    sourceShelves,
  ]);

  const activeNonCollapsedLayers = useMemo(() => {
    if (scopeMode !== 'focused' || hasDiscoveryFilter) return populatedLayers;
    return populatedLayers.filter((l) => visibleCountByLayer[l] > 0);
  }, [hasDiscoveryFilter, populatedLayers, scopeMode, visibleCountByLayer]);

  const lanesGridTemplate = useMemo(() => {
    if (scopeMode !== 'focused' || hasDiscoveryFilter) {
      return `repeat(${populatedLayers.length}, minmax(160px, 1fr))`;
    }
    return populatedLayers
      .map((l) => (visibleCountByLayer[l] === 0 ? '42px' : 'minmax(164px, 1fr)'))
      .join(' ');
  }, [hasDiscoveryFilter, populatedLayers, scopeMode, visibleCountByLayer]);

  const handleSelectLayout = useCallback(
    (mode: LayoutMode) => {
      setLayoutMode(mode);
      setHoveredEdge(null);
      if (mode === 'radial') {
        if (hasDiscoveryFilter) {
          onSelectLayerFilter('');
          setSelectedFamily('');
          setSelectedConcept('');
          setSelectedAssurance('');
          setQuery('');
        }
        if (scopeMode === 'full' && graph.nodes.length > RADIAL_FULL_LIMIT) {
          setScopeMode('focused');
        }
      }
    },
    [graph.nodes.length, hasDiscoveryFilter, onSelectLayerFilter, scopeMode],
  );

  const recomputeCurves = useCallback(() => {
    if (effectiveLayout !== 'lanes') {
      setCurves([]);
      return;
    }
    const container = canvasRef.current;
    if (!container) return;
    const cRect = container.getBoundingClientRect();
    if (cRect.width === 0 || cRect.height === 0) return;

    type RelRect = {
      left: number;
      right: number;
      top: number;
      bottom: number;
      height: number;
      midY: number;
      layer: LayerId;
    };

    const rectFor = (nodeId: string): RelRect | null => {
      const nodeEl = nodeElementsRef.current.get(nodeId);
      const node = graph.nodeById.get(nodeId);
      if (!node) return null;
      const targetEl =
        nodeEl ??
        (node.layer === 'source' || node.layer === 'extracted'
          ? shelfElementsRef.current.get(node.familyId)
          : undefined);
      if (!targetEl) return null;
      const r = targetEl.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      const top = r.top - cRect.top;
      const bottom = r.bottom - cRect.top;
      return {
        left: r.left - cRect.left,
        right: r.right - cRect.left,
        top,
        bottom,
        height: r.height,
        midY: (top + bottom) / 2,
        layer: node.layer,
      };
    };

    // Collect column bounds for skip-layer open-air bypass corridors in Focused Swimlanes mode
    const colIdx = new Map<LayerId, number>(activeNonCollapsedLayers.map((l, idx) => [l, idx]));
    const cardsByLayer = new Map<LayerId, RelRect[]>();
    for (const [nid, el] of nodeElementsRef.current.entries()) {
      const node = graph.nodeById.get(nid);
      if (!node) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const rel: RelRect = {
        left: r.left - cRect.left,
        right: r.right - cRect.left,
        top: r.top - cRect.top,
        bottom: r.bottom - cRect.top,
        height: r.height,
        midY: r.top - cRect.top + r.height / 2,
        layer: node.layer,
      };
      const arr = cardsByLayer.get(node.layer) ?? [];
      arr.push(rel);
      cardsByLayer.set(node.layer, arr);
    }

    const headEls = container.querySelectorAll('.datamap-column-header');
    let globalHeadBottom = 64;
    headEls.forEach((el) => {
      const b = el.getBoundingClientRect().bottom - cRect.top;
      if (b > globalHeadBottom) globalHeadBottom = b;
    });

    type Candidate = {
      edge: DataMapEdge;
      ur: RelRect;
      dr: RelRect;
      sameCol: boolean;
      state: SvgCurve['state'];
      skipCorridor?: 'top' | 'bottom';
      skipSpan?: number;
      interTop?: number;
      interBottom?: number;
      busY?: number;
      trackIdx?: number;
      trackCount?: number;
    };

    const candidates: Candidate[] = [];
    const topSkip: Candidate[] = [];
    const botSkip: Candidate[] = [];
    const allowSkipBypass = scopeMode === 'focused' && !hasDiscoveryFilter;

    for (const edge of graph.edges) {
      if (!allowedKinds.has(edge.kind)) continue;
      const up = graph.nodeById.get(edge.upstreamId);
      const down = graph.nodeById.get(edge.downstreamId);
      if (!up || !down) continue;
      const sameCol = edge.fromLayer === edge.toLayer;

      let state: SvgCurve['state'] = 'normal';
      if (hasDiscoveryFilter) {
        const upMatch = nodeMatchesAllFilters(up);
        const downMatch = nodeMatchesAllFilters(down);
        const isInLineage = lineage?.activeEdgeIds.has(edge.id) ?? false;

        if (
          selectedConcept &&
          !selectedAssurance &&
          !activeLayerFilter &&
          !selectedFamily &&
          !normalizedQuery
        ) {
          state = upMatch && downMatch ? 'active-concept' : 'dimmed';
        } else if (isInLineage && (upMatch || downMatch)) {
          state =
            edge.downstreamId === lineage?.focusId || lineage?.upstreamIds.has(edge.downstreamId)
              ? 'active-upstream'
              : 'active-downstream';
        } else if (upMatch && downMatch) {
          state = selectedConcept ? 'active-concept' : 'normal';
        } else if ((selectedAssurance || activeLayerFilter) && (upMatch || downMatch)) {
          state = 'normal';
        } else {
          state = 'dimmed';
        }
      } else if (lineage) {
        if (lineage.directEdgeIds.has(edge.id)) {
          state = edge.downstreamId === lineage.focusId ? 'active-upstream' : 'active-downstream';
        } else if (lineage.secondHopEdgeIds.has(edge.id)) {
          state = 'secondary';
        } else if (lineage.activeEdgeIds.has(edge.id)) {
          state = 'secondary';
        } else {
          state = 'dimmed';
        }
      }

      if (sameCol && (state === 'dimmed' || state === 'normal' || state === 'secondary')) continue;

      const ur = rectFor(edge.upstreamId);
      const dr = rectFor(edge.downstreamId);
      if (!ur || !dr) continue;

      const cand: Candidate = { edge, ur, dr, sameCol, state };

      if (
        allowSkipBypass &&
        !sameCol &&
        (state === 'active-upstream' || state === 'active-downstream' || state === 'secondary')
      ) {
        const c1 = colIdx.get(ur.layer);
        const c2 = colIdx.get(dr.layer);
        if (c1 !== undefined && c2 !== undefined && Math.abs(c2 - c1) >= 2) {
          const lo = Math.min(c1, c2);
          const hi = Math.max(c1, c2);
          const interCards: RelRect[] = [];
          for (let ci = lo + 1; ci < hi; ci++) {
            const layerId = activeNonCollapsedLayers[ci];
            if (layerId) interCards.push(...(cardsByLayer.get(layerId) ?? []));
          }
          if (interCards.length > 0) {
            const interTop = Math.min(...interCards.map((r) => r.top));
            const interBottom = Math.max(...interCards.map((r) => r.bottom));
            const topBase = (globalHeadBottom + interTop) / 2;
            const botBase = interBottom + 14;
            const topCost = Math.abs(ur.midY - topBase) + Math.abs(dr.midY - topBase);
            const botCost = Math.abs(ur.midY - botBase) + Math.abs(dr.midY - botBase);
            cand.skipCorridor =
              state === 'secondary' && botCost <= topCost + 90
                ? 'bottom'
                : topCost <= botCost
                  ? 'top'
                  : 'bottom';
            cand.skipSpan = hi - lo;
            cand.interTop = interTop;
            cand.interBottom = interBottom;
            if (cand.skipCorridor === 'top') topSkip.push(cand);
            else botSkip.push(cand);
          }
        }
      }

      candidates.push(cand);
    }

    // Assign open-air highway tracks for skip-column edges
    topSkip.sort((a, b) => (b.skipSpan ?? 0) - (a.skipSpan ?? 0) || a.dr.midY - b.dr.midY);
    botSkip.sort((a, b) => (a.skipSpan ?? 0) - (b.skipSpan ?? 0) || a.dr.midY - b.dr.midY);

    if (topSkip.length > 0) {
      const minInterTop = Math.min(...topSkip.map((c) => c.interTop ?? globalHeadBottom + 28));
      const avail = Math.max(10, minInterTop - globalHeadBottom - 16);
      const step = Math.min(9, topSkip.length > 1 ? avail / (topSkip.length - 1) : 9);
      const totalH = (topSkip.length - 1) * step;
      const startY = Math.max(globalHeadBottom + 7, (globalHeadBottom + minInterTop) / 2 - totalH / 2);
      topSkip.forEach((c, idx) => {
        c.busY = startY + idx * step;
        c.trackIdx = idx;
        c.trackCount = topSkip.length;
      });
    }
    if (botSkip.length > 0) {
      const maxInterBot = Math.max(...botSkip.map((c) => c.interBottom ?? 0));
      botSkip.forEach((c, idx) => {
        c.busY = maxInterBot + 12 + idx * 8;
        c.trackIdx = idx;
        c.trackCount = botSkip.length;
      });
    }

    // Compute fanned Y ports per node-side so lines never smudge onto one pixel
    const outBuckets = new Map<string, { cand: Candidate; sortY: number }[]>();
    const inBuckets = new Map<string, { cand: Candidate; sortY: number }[]>();
    for (const cand of candidates) {
      const outSortY = cand.skipCorridor
        ? cand.skipCorridor === 'top'
          ? -10000 + (cand.busY ?? 0)
          : 10000 + (cand.busY ?? 0)
        : cand.dr.midY;
      const inSortY = cand.skipCorridor
        ? cand.skipCorridor === 'top'
          ? -10000 - (cand.busY ?? 0)
          : 10000 - (cand.busY ?? 0)
        : cand.ur.midY;
      const outArr = outBuckets.get(cand.edge.upstreamId) ?? [];
      outArr.push({ cand, sortY: outSortY });
      outBuckets.set(cand.edge.upstreamId, outArr);
      const inArr = inBuckets.get(cand.edge.downstreamId) ?? [];
      inArr.push({ cand, sortY: inSortY });
      inBuckets.set(cand.edge.downstreamId, inArr);
    }
    for (const list of outBuckets.values()) list.sort((a, b) => a.sortY - b.sortY);
    for (const list of inBuckets.values()) list.sort((a, b) => a.sortY - b.sortY);

    const portY = (
      rect: RelRect,
      list: { cand: Candidate; sortY: number }[] | undefined,
      cand: Candidate,
    ) => {
      if (!list || list.length <= 1) return rect.midY;
      const idx = list.findIndex((x) => x.cand === cand);
      const pad = Math.min(12, rect.height * 0.22);
      const span = Math.max(6, rect.height - pad * 2);
      const frac = idx < 0 ? 0.5 : idx / (list.length - 1);
      return rect.top + pad + span * frac;
    };

    const ARROW_PAD = 4.5;
    const nextCurves: SvgCurve[] = [];
    for (const cand of candidates) {
      const { edge, ur, dr, sameCol, state } = cand;
      const isActive =
        state === 'active-upstream' || state === 'active-downstream' || state === 'active-concept';
      let d: string;
      let x1: number;
      let y1: number;
      let x2: number;
      let y2: number;
      let arrowDir: 'right' | 'left' = 'right';

      if (sameCol) {
        x1 = ur.right;
        y1 = portY(ur, outBuckets.get(edge.upstreamId), cand);
        x2 = dr.right;
        y2 = portY(dr, inBuckets.get(edge.downstreamId), cand);
        const bulge = Math.min(26, Math.max(14, Math.abs(y2 - y1) * 0.2));
        const endX = x2 + (isActive ? ARROW_PAD : 0);
        d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + bulge).toFixed(1)} ${y1.toFixed(1)}, ${(endX + bulge).toFixed(1)} ${y2.toFixed(1)}, ${endX.toFixed(1)} ${y2.toFixed(1)}`;
        arrowDir = 'left';
      } else if (cand.skipCorridor && cand.busY !== undefined) {
        const leftToRight = ur.left < dr.left;
        const dir = leftToRight ? 1 : -1;
        x1 = leftToRight ? ur.right : ur.left;
        x2 = leftToRight ? dr.left : dr.right;
        y1 = portY(ur, outBuckets.get(edge.upstreamId), cand);
        y2 = portY(dr, inBuckets.get(edge.downstreamId), cand);
        const riserOffset = 10 + (cand.trackIdx ?? 0) * 6;
        const dropOffset = 12 + ((cand.trackCount ?? 1) - 1 - (cand.trackIdx ?? 0)) * 6;
        const gx1 = x1 + dir * riserOffset;
        const gx2 = x2 - dir * dropOffset;
        const endX = x2 - dir * (isActive ? ARROW_PAD : 0);
        d = roundedOrthogonalPath(
          [
            [x1, y1],
            [gx1, y1],
            [gx1, cand.busY],
            [gx2, cand.busY],
            [gx2, y2],
            [endX, y2],
          ],
          8,
        );
        arrowDir = leftToRight ? 'right' : 'left';
      } else {
        const leftToRight = ur.left < dr.left;
        const dir = leftToRight ? 1 : -1;
        x1 = leftToRight ? ur.right : ur.left;
        x2 = leftToRight ? dr.left : dr.right;
        y1 = portY(ur, outBuckets.get(edge.upstreamId), cand);
        y2 = portY(dr, inBuckets.get(edge.downstreamId), cand);
        const endX = x2 - dir * (isActive ? ARROW_PAD : 0);
        const dx = Math.min(Math.max(18, Math.abs(endX - x1) * 0.45), 68);
        d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx * dir).toFixed(1)} ${y1.toFixed(1)}, ${(endX - dx * dir).toFixed(1)} ${y2.toFixed(1)}, ${endX.toFixed(1)} ${y2.toFixed(1)}`;
        arrowDir = leftToRight ? 'right' : 'left';
      }

      nextCurves.push({ id: edge.id, edge, d, kind: edge.kind, state, x1, y1, x2, y2, arrowDir });
    }

    nextCurves.sort((a, b) => {
      const rank = (s: SvgCurve['state']) =>
        s === 'dimmed' ? 0 : s === 'normal' ? 1 : s === 'secondary' ? 2 : 3;
      return rank(a.state) - rank(b.state);
    });
    setCurves(nextCurves);
  }, [
    activeLayerFilter,
    activeNonCollapsedLayers,
    allowedKinds,
    effectiveLayout,
    graph,
    hasDiscoveryFilter,
    lineage,
    nodeMatchesAllFilters,
    normalizedQuery,
    scopeMode,
    selectedAssurance,
    selectedConcept,
    selectedFamily,
  ]);

  useLayoutEffect(() => {
    recomputeCurves();
  }, [
    recomputeCurves,
    effectiveLayout,
    scopeMode,
    show2Hop,
    filtersOpen,
    expandedShelves,
    collapsedShelves,
    query,
    selectedFamily,
    selectedConcept,
    selectedAssurance,
    activeLayerFilter,
    focusedId,
  ]);

  useEffect(() => {
    const container = canvasRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => recomputeCurves());
    ro.observe(container);
    window.addEventListener('resize', recomputeCurves);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', recomputeCurves);
    };
  }, [recomputeCurves]);

  const relationshipCount = graph.edges.filter((e) => e.kind === 'relationship').length;
  const recipeEdgeCount = graph.edges.filter((e) => e.kind === 'recipe').length;

  const transitionOptions = useMemo(() => extractEdgeTransitions(graph.edges), [graph.edges]);

  useEffect(() => {
    if (!transitionOptions.some((opt) => opt.id === ledgerTransition)) {
      setLedgerTransition('all');
    }
  }, [ledgerTransition, transitionOptions]);

  const isFocusedLedgerOnly =
    scopeMode === 'focused' && !hasDiscoveryFilter && ledgerScope === 'focused' && Boolean(lineage);

  const baseTransitionFilteredEdges = useMemo(() => {
    return graph.edges.filter((edge) => {
      if (!allowedKinds.has(edge.kind)) return false;
      const transition = `${edge.fromLayer}->${edge.toLayer}`;
      if (ledgerTransition === 'cross' && edge.fromLayer === edge.toLayer) return false;
      if (ledgerTransition === 'intra' && edge.fromLayer !== edge.toLayer) return false;
      if (
        ledgerTransition !== 'all' &&
        ledgerTransition !== 'cross' &&
        ledgerTransition !== 'intra' &&
        transition !== ledgerTransition
      ) {
        return false;
      }

      const up = graph.nodeById.get(edge.upstreamId);
      const down = graph.nodeById.get(edge.downstreamId);
      if (!up || !down) return false;

      if (hasDiscoveryFilter) {
        if (selectedConcept && !(conceptNodeIds.has(up.id) && conceptNodeIds.has(down.id))) {
          return false;
        }
        const upAll = nodeMatchesAllFilters(up);
        const downAll = nodeMatchesAllFilters(down);
        if (normalizedQuery) {
          const upNonQ = nodeMatchesNonQueryFilters(up);
          const downNonQ = nodeMatchesNonQueryFilters(down);
          const edgeTextMatches =
            edge.sourceFields.toLowerCase().includes(normalizedQuery) ||
            edge.targetFields.toLowerCase().includes(normalizedQuery) ||
            edge.meaning.toLowerCase().includes(normalizedQuery);
          if (!upAll && !downAll && !((upNonQ || downNonQ) && edgeTextMatches)) {
            return false;
          }
        } else if (!upAll && !downAll) {
          return false;
        }
      }
      return true;
    });
  }, [
    allowedKinds,
    conceptNodeIds,
    graph,
    hasDiscoveryFilter,
    ledgerTransition,
    nodeMatchesAllFilters,
    nodeMatchesNonQueryFilters,
    normalizedQuery,
    selectedConcept,
  ]);

  const focusedLedgerEdgeCount = useMemo(() => {
    if (!lineage) return baseTransitionFilteredEdges.length;
    return baseTransitionFilteredEdges.filter((edge) => lineage.activeEdgeIds.has(edge.id)).length;
  }, [baseTransitionFilteredEdges, lineage]);

  const filteredLedgerEdges = useMemo(() => {
    if (!isFocusedLedgerOnly || !lineage) return baseTransitionFilteredEdges;
    return baseTransitionFilteredEdges.filter((edge) => lineage.activeEdgeIds.has(edge.id));
  }, [baseTransitionFilteredEdges, isFocusedLedgerOnly, lineage]);

  function resetAllFilters() {
    onSelectLayerFilter('');
    setSelectedFamily('');
    setSelectedConcept('');
    setSelectedAssurance('');
    setQuery('');
    setShowRelationships(true);
    setShowRecipes(true);
  }

  function renderHierarchicalNode(item: HierarchicalNodeItem) {
    const { node, depth, isLastSibling, intraDescendantCount } = item;
    const isFocused = focusedId === node.id;
    const isDirectUp = lineage?.directUpstreamIds.has(node.id) ?? false;
    const isDirectDown = lineage?.directDownstreamIds.has(node.id) ?? false;
    const isSecondary =
      !isFocused && !isDirectUp && !isDirectDown && (lineage?.secondHopIds.has(node.id) ?? false);
    const isHoverEnd =
      hoveredEdge !== null &&
      (hoveredEdge.upstreamId === node.id || hoveredEdge.downstreamId === node.id);
    const matchesFilters = hasDiscoveryFilter ? nodeMatchesAllFilters(node) : false;
    const isConceptMatch = Boolean(selectedConcept && matchesFilters);
    const isDimmed = hasDiscoveryFilter
      ? !matchesFilters
      : Boolean(lineage && !lineage.activeNodeIds.has(node.id) && graph.edges.length > 0);

    const isTierHub = depth === 0 && (intraDescendantCount > 0 || item.totalDownstreamCount >= 3);
    const description = node.purpose || node.rowMeaning;

    const showModelTag = node.origin === 'model';
    const showHumanTag = node.origin === 'human';
    const showViewTag = node.physicalKind === 'view';
    const showLiveTag = node.accessState === 'available';
    const showRefTag =
      node.accessState === 'no_versions' &&
      (node.layer === 'source' || node.layer === 'original');

    const classes = [
      'datamap-node',
      `layer-${node.layer}`,
      isTierHub ? 'is-tier-hub' : '',
      depth > 0 ? 'is-tier-child' : '',
      isFocused ? 'is-focused' : '',
      !isFocused && isDirectUp ? 'is-upstream' : '',
      !isFocused && isDirectDown ? 'is-downstream' : '',
      isSecondary ? 'is-secondary' : '',
      isHoverEnd ? 'is-hover-end' : '',
      isConceptMatch || (hasDiscoveryFilter && matchesFilters && !isFocused) ? 'is-concept-match' : '',
      isDimmed ? 'is-dimmed' : '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div
        key={node.id}
        className={`datamap-tree-item depth-${depth} ${isLastSibling ? 'is-last' : ''}`}
      >
        <div ref={(el) => setNodeRef(node.id, el)} className={classes}>
          <button
            type="button"
            className="datamap-node-main"
            aria-pressed={isFocused}
            onClick={() => selectNode(node.id, true)}
          >
            {(showModelTag || showHumanTag || showViewTag || showLiveTag || showRefTag) && (
              <span className="datamap-node-tags">
                {showLiveTag && (
                  <span className="datamap-node-tag live">
                    <span aria-hidden="true">● </span>Live
                  </span>
                )}
                {showRefTag && <span className="datamap-node-tag ref">Upstream ref</span>}
                {showModelTag && <span className="datamap-node-tag model">LLM</span>}
                {showHumanTag && <span className="datamap-node-tag human">Human</span>}
                {showViewTag && <span className="datamap-node-tag view">View</span>}
                <span className="sr-only">. </span>
              </span>
            )}
            <span className="datamap-node-title">{node.title}</span>
            {description && (
              <>
                <span className="sr-only">. </span>
                <span className="datamap-node-desc" title={description}>
                  {description}
                </span>
              </>
            )}
          </button>
        </div>
      </div>
    );
  }

  // Prepare sample rows for the Focused Dataset Panel (live Parquet if connected, else ODCS schema examples)
  const inspectorSampleRows =
    focusedLiveCache && focusedLiveCache.rows.length > 0
      ? focusedLiveCache.rows
      : (focusedNode?.schemaSampleRows ?? []);
  const isLiveSample = Boolean(focusedLiveCache && focusedLiveCache.rows.length > 0);

  const normalizedColFilter = columnFilter.trim().toLowerCase();
  const visibleColumns = useMemo(() => {
    if (!focusedNode) return [];
    if (!normalizedColFilter) return focusedNode.columns;
    return focusedNode.columns.filter(
      (c) =>
        c.name.toLowerCase().includes(normalizedColFilter) ||
        (c.description?.toLowerCase().includes(normalizedColFilter) ?? false) ||
        c.fullType.toLowerCase().includes(normalizedColFilter),
    );
  }, [focusedNode, normalizedColFilter]);

  function renderFamilyShelves(
    shelves: { id: string; label: string; items: HierarchicalNodeItem[] }[],
    emptyText: string,
  ) {
    if (shelves.length === 0) {
      return <p className="datamap-empty-col">{emptyText}</p>;
    }
    return shelves.map((shelf) => {
      const isCollapsed = !!collapsedShelves[shelf.id];
      const isExpanded =
        !!expandedShelves[shelf.id] ||
        Boolean(normalizedQuery) ||
        scopeMode === 'focused';
      const visibleItems = isExpanded
        ? shelf.items
        : shelf.items.filter(
            (item, idx) =>
              idx < DEFAULT_SHELF_LIMIT ||
              (lineage?.activeNodeIds.has(item.node.id) ?? false) ||
              (hasDiscoveryFilter && nodeMatchesAllFilters(item.node)),
          );
      const hiddenCount = shelf.items.length - visibleItems.length;

      return (
        <div
          key={shelf.id}
          className="datamap-family-shelf"
          ref={(el) => setShelfRef(shelf.id, el)}
        >
          <button
            type="button"
            className="datamap-family-header"
            aria-expanded={!isCollapsed}
            onClick={() =>
              setCollapsedShelves((prev) => ({
                ...prev,
                [shelf.id]: !prev[shelf.id],
              }))
            }
          >
            <span>
              <span aria-hidden="true">{isCollapsed ? '▸ ' : '▾ '}</span>
              {shelf.label}
            </span>
            <span className="datamap-family-count">{shelf.items.length}</span>
          </button>
          {!isCollapsed && (
            <>
              {visibleItems.map(renderHierarchicalNode)}
              {hiddenCount > 0 && (
                <button
                  type="button"
                  className="datamap-family-more"
                  onClick={() =>
                    setExpandedShelves((prev) => ({ ...prev, [shelf.id]: true }))
                  }
                >
                  Show {hiddenCount} more in {shelf.label}
                </button>
              )}
              {isExpanded &&
                !normalizedQuery &&
                scopeMode === 'full' &&
                shelf.items.length > DEFAULT_SHELF_LIMIT && (
                  <button
                    type="button"
                    className="datamap-family-more"
                    onClick={() =>
                      setExpandedShelves((prev) => ({
                        ...prev,
                        [shelf.id]: false,
                      }))
                    }
                  >
                    Show fewer in {shelf.label}
                  </button>
                )}
            </>
          )}
        </div>
      );
    });
  }

  const visibleConcepts = showAllConcepts
    ? sharedConcepts
    : sharedConcepts.slice(0, CONCEPT_PREVIEW_LIMIT);

  const selectedAssuranceLabel = assuranceOptions.find((o) => o.id === selectedAssurance)?.label;
  const selectedFamilyLabel = familyOptions.find((f) => f.id === selectedFamily)?.label;
  const selectedConceptLabel = activeConceptObj?.shortName;

  return (
    <section className="datamap-page" aria-label="Data map and layer lineage">
      <div className="datamap-hero">
        <div>
          <p className="eyebrow">Lineage &amp; architecture · {layerRangeLabel}</p>
          <h1>{snapshot.title}</h1>
          <p className="datamap-hero-sub">
            Trace how raw files (<code>L0</code>) become normalized source tables (<code>L1</code>),
            extracted passages (<code>L2</code>), linked entities (<code>L3</code>), and answers (
            <code>L4</code>). Select any table to inspect its joins, sample rows, and fields.
          </p>
        </div>
      </div>

      {/* Composed Single-Bar Map Controls */}
      <DataMapToolbar
        query={query}
        setQuery={setQuery}
        normalizedQuery={normalizedQuery}
        layoutMode={effectiveLayout}
        onSelectLayout={handleSelectLayout}
        show2Hop={show2Hop}
        setShow2Hop={setShow2Hop}
        canToggle2Hop={canToggle2Hop}
        scopeMode={scopeMode}
        setScopeMode={setScopeMode}
        totalNodes={graph.nodes.length}
        filtersOpen={filtersOpen}
        setFiltersOpen={setFiltersOpen}
        filtersPanelId={filtersPanelId}
        activeFilterCount={activeFilterCount}
        hasDiscoveryFilter={hasDiscoveryFilter}
        showRelationships={showRelationships}
        setShowRelationships={setShowRelationships}
        relationshipCount={relationshipCount}
        showRecipes={showRecipes}
        setShowRecipes={setShowRecipes}
        recipeEdgeCount={recipeEdgeCount}
        resetAllFilters={resetAllFilters}
        assuranceOptions={assuranceOptions}
        selectedAssurance={selectedAssurance}
        setSelectedAssurance={setSelectedAssurance}
        familyOptions={familyOptions}
        selectedFamily={selectedFamily}
        setSelectedFamily={setSelectedFamily}
        sharedConcepts={sharedConcepts}
        visibleConcepts={visibleConcepts}
        selectedConcept={selectedConcept}
        setSelectedConcept={setSelectedConcept}
        showAllConcepts={showAllConcepts}
        setShowAllConcepts={setShowAllConcepts}
        conceptPreviewLimit={CONCEPT_PREVIEW_LIMIT}
        activeLayerFilter={activeLayerFilter}
        onSelectLayerFilter={onSelectLayerFilter}
        selectedAssuranceLabel={selectedAssuranceLabel}
        selectedFamilyLabel={selectedFamilyLabel}
        selectedConceptLabel={selectedConceptLabel}
      />

      {/* Live Edge Readout & Focused Lineage Status Bar */}
      <div className="datamap-scope-banner datamap-edge-bar">
        <div className="datamap-edge-bar-text">
          {hoveredEdge ? (
            <>
              <span className="datamap-edge-badge">
                {hoveredEdge.kind === 'recipe' ? 'SQL derivation' : 'Key join'}
              </span>
              <strong>{graph.nodeById.get(hoveredEdge.upstreamId)?.title}</strong>
              <span aria-hidden="true">→</span>
              <strong>{graph.nodeById.get(hoveredEdge.downstreamId)?.title}</strong>
              <code>
                {hoveredEdge.kind === 'recipe'
                  ? hoveredEdge.sourceFields
                  : `${hoveredEdge.upstreamFields} ← ${hoveredEdge.downstreamFields}`}
              </code>
              {hoveredEdge.meaning && (
                <span className="datamap-edge-meaning">— {hoveredEdge.meaning}</span>
              )}
            </>
          ) : (
            <span>
              Focused on <strong>{focusedNode?.title ?? 'selected table'}</strong>
              {' · '}
              {lineage?.directUpstreamEdges.length ?? 0} direct in ·{' '}
              {lineage?.directDownstreamEdges.length ?? 0} direct out
              <span className="datamap-edge-hint">
                {' '}
                · Click any table to refocus, or hover a connecting line to inspect its join rule.
              </span>
            </span>
          )}
        </div>
        {scopeMode === 'focused' && !hasDiscoveryFilter && graph.nodes.length > visibleCanvasCount && (
          <button
            type="button"
            className="datamap-scope-banner-btn"
            onClick={() => setScopeMode('full')}
          >
            +{graph.nodes.length - visibleCanvasCount} other tables — Show full map
          </button>
        )}
      </div>

      {/* Viewport-Bounded Split Workbench: Radial Graph or 5-Layer Swimlanes + Sticky Right Inspector */}
      <div className="datamap-workbench">
        <div
          className={`datamap-canvas-scroll${effectiveLayout === 'radial' ? ' is-radial' : ''}`}
          ref={scrollContainerRef}
          tabIndex={0}
          role="region"
          aria-label="Data map lineage canvas"
          onScroll={effectiveLayout === 'lanes' ? recomputeCurves : undefined}
        >
          {effectiveLayout === 'radial' && focusedNode ? (
            <RadialDataMap
              graph={graph}
              focusedNode={focusedNode}
              lineage={lineage}
              allowedKinds={allowedKinds}
              show2Hop={show2Hop}
              extraNodes={
                scopeMode === 'full' && graph.nodes.length <= RADIAL_FULL_LIMIT
                  ? graph.nodes
                  : undefined
              }
              hoveredEdgeId={hoveredEdge?.id ?? null}
              onHoverEdge={setHoveredEdge}
              onSelectNode={(id) => selectNode(id, false)}
              onShowFullMap={() => {
                setLayoutMode('lanes');
                setScopeMode('full');
              }}
            />
          ) : (
            <div className="datamap-canvas" ref={canvasRef}>
              {/* ALL swimlane curves sit cleanly BEHIND opaque node cards */}
              <svg className="datamap-svg-overlay datamap-svg-base" aria-hidden="true">
                {curves.map((curve) => {
                  const isHovered = hoveredEdge?.id === curve.id;
                  return (
                    <path
                      key={curve.id}
                      d={curve.d}
                      className={`datamap-edge-path kind-${curve.kind} ${curve.state} ${isHovered ? 'is-hovered' : ''}`}
                    />
                  );
                })}
              </svg>

              <div
                className="datamap-columns"
                style={
                  {
                    '--datamap-col-count': populatedLayers.length,
                    gridTemplateColumns: lanesGridTemplate,
                  } as CSSProperties
                }
              >
                {populatedLayers.map((layer) => {
                  const meta = LAYER_META[layer];
                  const layerItems = hierarchicalByLayer[layer];
                  const totalInLayer = graph.byLayer[layer].length;
                  const isLayerActive = activeLayerFilter === layer;
                  const visibleInLayer = visibleCountByLayer[layer];

                  if (
                    scopeMode === 'focused' &&
                    !hasDiscoveryFilter &&
                    visibleInLayer === 0 &&
                    totalInLayer > 0
                  ) {
                    return (
                      <button
                        key={layer}
                        type="button"
                        className={`datamap-collapsed-rail layer-${layer}`}
                        title={`${meta.shortLabel}: 0 of ${totalInLayer} tables in this focused lineage. Click to view full map.`}
                        onClick={() => setScopeMode('full')}
                      >
                        <LayerPill layer={layer} compact />
                        <span className="datamap-rail-vertical">
                          {meta.shortLabel.replace(/^L\d\s*/, '')} · 0/{totalInLayer}
                        </span>
                      </button>
                    );
                  }

                  return (
                    <div key={layer} className="datamap-column" data-layer={layer}>
                      <button
                        type="button"
                        className={`datamap-column-header layer-${layer}`}
                        aria-pressed={isLayerActive}
                        title={`${meta.shortLabel}: ${meta.summary} Click to filter by ${meta.code}.`}
                        onClick={() => onSelectLayerFilter(isLayerActive ? '' : layer)}
                      >
                        <span className="datamap-column-header-top">
                          <LayerPill layer={layer} />
                          <span className="datamap-family-count">
                            {visibleInLayer === totalInLayer
                              ? totalInLayer
                              : `${visibleInLayer}/${totalInLayer}`}
                            <span className="sr-only"> tables</span>
                          </span>
                        </span>
                        <span className="sr-only">. </span>
                        <span className="datamap-column-header-title">{meta.title}</span>
                        <span className="sr-only">. </span>
                        <span className="datamap-column-header-rule">{meta.rule}</span>
                      </button>

                      <div className="datamap-column-body">
                        {layer === 'source' && graph.familiesInSource.length > 1 ? (
                          renderFamilyShelves(
                            sourceShelves,
                            scopeMode === 'focused' && !hasDiscoveryFilter
                              ? 'No L1 tables in this lineage.'
                              : 'No L1 tables match this filter.',
                          )
                        ) : layer === 'extracted' && graph.familiesInExtracted.length > 1 ? (
                          renderFamilyShelves(
                            extractedShelves,
                            scopeMode === 'focused' && !hasDiscoveryFilter
                              ? 'No L2 tables in this lineage.'
                              : 'No L2 tables match this filter.',
                          )
                        ) : layerItems.length > 0 ? (
                          layerItems.map(renderHierarchicalNode)
                        ) : (
                          <p className="datamap-empty-col">
                            {totalInLayer === 0
                              ? `No ${meta.code} tables in this catalog.`
                              : scopeMode === 'focused' && !hasDiscoveryFilter
                                ? `No ${meta.code} tables in this lineage.`
                                : `No ${meta.code} tables match.`}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Port dots, directional arrowheads & interactive hover targets sit cleanly at card boundaries */}
              <svg className="datamap-svg-overlay datamap-svg-ports" aria-hidden="true">
                {curves.map((curve) => {
                  const isHovered = hoveredEdge?.id === curve.id;
                  const isActive =
                    curve.state === 'active-upstream' ||
                    curve.state === 'active-downstream' ||
                    curve.state === 'active-concept';
                  const portClass = isHovered
                    ? 'is-hovered'
                    : curve.state === 'active-upstream'
                      ? 'is-up'
                      : curve.state === 'active-concept'
                        ? 'is-concept'
                        : 'is-down';
                  return (
                    <g key={curve.id}>
                      {(isActive || isHovered) && (
                        <>
                          <circle
                            cx={curve.x1}
                            cy={curve.y1}
                            r={isHovered ? 3.2 : 2.3}
                            className={`datamap-port-fill ${portClass}`}
                          />
                          <polygon
                            points={laneArrowPoints(
                              curve.x2,
                              curve.y2,
                              curve.arrowDir,
                              isHovered ? 6.5 : 5.2,
                            )}
                            className={`datamap-port-fill ${portClass}`}
                          />
                        </>
                      )}
                      {curve.state !== 'dimmed' && (
                        <path
                          d={curve.d}
                          className="datamap-edge-hit"
                          onMouseEnter={() => setHoveredEdge(curve.edge)}
                          onMouseLeave={() => setHoveredEdge(null)}
                        />
                      )}
                    </g>
                  );
                })}
              </svg>
            </div>
          )}
        </div>

        {/* Sticky Right-Hand Inspector Drawer */}
        <DataMapInspector
          focusedNode={focusedNode}
          focusedHierarchy={focusedHierarchy}
          onOpenDataset={onOpenDataset}
          inspectorTab={inspectorTab}
          setInspectorTab={setInspectorTab}
          tabLineageId={tabLineageId}
          tabSchemaId={tabSchemaId}
          panelLineageId={panelLineageId}
          panelSchemaId={panelSchemaId}
          tabLineageRef={tabLineageRef}
          tabSchemaRef={tabSchemaRef}
          selectNode={selectNode}
          selectedConcept={selectedConcept}
          setSelectedConcept={setSelectedConcept}
          lineage={lineage}
          nodeById={graph.nodeById}
          isLiveSample={isLiveSample}
          inspectorSampleRows={inspectorSampleRows}
          focusedLiveCache={focusedLiveCache}
          columnFilter={columnFilter}
          setColumnFilter={setColumnFilter}
          visibleColumns={visibleColumns}
        />
      </div>

      {/* Searchable Relationship & Derivation Ledger */}
      <div className="datamap-ledger">
        <div className="datamap-ledger-header">
          <div>
            <h2>Declared relationships &amp; SQL derivations</h2>
            <p className="datamap-hop-meaning">
              Showing {Math.min(ledgerLimit, filteredLedgerEdges.length)} of{' '}
              {filteredLedgerEdges.length} connections. Click any table to highlight its lineage
              above.
            </p>
          </div>
          <div className="datamap-ledger-controls">
            {scopeMode === 'focused' && !hasDiscoveryFilter && graph.edges.length > 0 && (
              <div className="datamap-scope-switch" role="group" aria-label="Ledger scope">
                <button
                  type="button"
                  aria-pressed={ledgerScope === 'focused'}
                  onClick={() => setLedgerScope('focused')}
                >
                  Focused edges ({focusedLedgerEdgeCount})
                </button>
                <button
                  type="button"
                  aria-pressed={ledgerScope === 'all'}
                  onClick={() => setLedgerScope('all')}
                >
                  All edges ({baseTransitionFilteredEdges.length})
                </button>
              </div>
            )}
            <div className="datamap-edge-toggles" role="group" aria-label="Filter relationship transitions">
              {transitionOptions.map((opt) => (
                <button
                  type="button"
                  key={opt.id}
                  className="datamap-chip"
                  aria-pressed={ledgerTransition === opt.id}
                  onClick={() => {
                    setLedgerTransition(opt.id);
                    setLedgerLimit(50);
                  }}
                >
                  {opt.label} ({opt.count})
                </button>
              ))}
            </div>
          </div>
        </div>

        <div
          className="datamap-ledger-table-wrap"
          tabIndex={0}
          role="region"
          aria-label="Declared relationships and SQL derivations ledger"
        >
          <table className="datamap-ledger-table">
            <caption className="sr-only">
              Declared relationships and SQL derivations
            </caption>
            <thead>
              <tr>
                <th scope="col">Flow</th>
                <th scope="col">Upstream source / hub</th>
                <th scope="col">Downstream dependent</th>
                <th scope="col">Join keys / binding</th>
                <th scope="col">Kind</th>
                <th scope="col">Meaning</th>
              </tr>
            </thead>
            <tbody>
              {filteredLedgerEdges.slice(0, ledgerLimit).map((edge) => {
                const up = graph.nodeById.get(edge.upstreamId);
                const down = graph.nodeById.get(edge.downstreamId);
                if (!up || !down) return null;
                const isHighlighted = lineage?.activeEdgeIds.has(edge.id) ?? false;
                return (
                  <tr key={edge.id} className={isHighlighted ? 'is-highlighted' : ''}>
                    <td>
                      <LayerPill layer={edge.fromLayer} compact />{' '}
                      <span aria-hidden="true">→</span>{' '}
                      <LayerPill layer={edge.toLayer} compact />
                    </td>
                    <td>
                      <button
                        type="button"
                        className="datamap-ledger-link"
                        onClick={() => selectNode(up.id, true, true)}
                      >
                        {up.title}
                      </button>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="datamap-ledger-link"
                        onClick={() => selectNode(down.id, true, true)}
                      >
                        {down.title}
                      </button>
                    </td>
                    <td>
                      <code>
                        {edge.kind === 'recipe'
                          ? `SQL input (${edge.sourceFields})`
                          : `${edge.upstreamFields} ← ${edge.downstreamFields}`}
                      </code>
                    </td>
                    <td>
                      <span className="datamap-key-pill">
                        {edge.kind === 'recipe' ? 'SQL recipe' : edge.cardinality || 'relationship'}
                      </span>
                    </td>
                    <td>{edge.meaning}</td>
                  </tr>
                );
              })}
              {filteredLedgerEdges.length === 0 && (
                <tr>
                  <td colSpan={6} className="muted">
                    No relationships match the active filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {filteredLedgerEdges.length > ledgerLimit && (
          <div style={{ marginTop: 12 }}>
            <button
              type="button"
              className="button secondary"
              onClick={() => setLedgerLimit((n) => n + 50)}
            >
              Show {Math.min(50, filteredLedgerEdges.length - ledgerLimit)} more connections
            </button>
          </div>
        )}
      </div>
      <div className="sr-only" role="status" aria-live="polite">
        {selectionAnnouncement}
      </div>
    </section>
  );
}
