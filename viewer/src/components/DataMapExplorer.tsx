import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CatalogSnapshot, ReadRequest, ReadResult } from '../domain/types';
import { request } from '../lib/client';
import { releaseFor, selectedVersion, textValue, versionsOf } from '../lib/display';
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

type SvgCurve = {
  id: string;
  d: string;
  kind: DataMapEdgeKind;
  state: 'active-upstream' | 'active-downstream' | 'active-concept' | 'dimmed' | 'normal';
};

type ScopeMode = 'focused' | 'full';
type InspectorTab = 'lineage' | 'schema';

const DEFAULT_SHELF_LIMIT = 14;
const EGO_DEFAULT_THRESHOLD = 18;
const CONCEPT_PREVIEW_LIMIT = 12;

export function LayerPill({
  layer,
  compact = false,
}: {
  layer: LayerId;
  compact?: boolean;
}) {
  const meta = LAYER_META[layer];
  return (
    <span className={`layer-pill layer-${layer}`} title={`${meta.shortLabel} — ${meta.title}`}>
      <span className="layer-pill-code">{meta.code}</span>
      {!compact && <span>{meta.id.charAt(0).toUpperCase() + meta.id.slice(1)}</span>}
    </span>
  );
}

export function DataMapExplorer({
  snapshot,
  initialDatasetId,
  activeLayerFilter,
  onSelectLayerFilter,
  onOpenDataset,
  onFocusDataset,
}: {
  snapshot: CatalogSnapshot;
  initialDatasetId?: string;
  activeLayerFilter: LayerId | '';
  onSelectLayerFilter: (layer: LayerId | '') => void;
  onOpenDataset: (datasetId: string, tab?: 'Overview' | 'Data' | 'Connections') => void;
  onFocusDataset?: (datasetId: string) => void;
}) {
  const graph = useMemo(() => buildDataMapGraph(snapshot), [snapshot]);

  const degreeById = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of graph.edges) {
      map.set(e.upstreamId, (map.get(e.upstreamId) ?? 0) + 1);
      map.set(e.downstreamId, (map.get(e.downstreamId) ?? 0) + 1);
    }
    return map;
  }, [graph]);

  const defaultFocusId = useMemo(() => {
    if (initialDatasetId && graph.nodeById.has(initialDatasetId)) return initialDatasetId;
    const ranked = [...graph.nodes].sort((a, b) => {
      const degDiff = (degreeById.get(b.id) ?? 0) - (degreeById.get(a.id) ?? 0);
      if (degDiff !== 0) return degDiff;
      return LAYER_ORDER.indexOf(a.layer) - LAYER_ORDER.indexOf(b.layer);
    });
    return ranked[0]?.id ?? '';
  }, [graph, degreeById, initialDatasetId]);

  const [focusedId, setFocusedId] = useState<string>(defaultFocusId);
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
    const rep = snapshot.catalog.representations.find(
      (r) => r.version === ver.id && r.availability === 'available',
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
    const opts: { id: string; label: string; count: number }[] = [
      { id: 'publisher', label: 'Publisher', count: graph.nodes.filter((n) => n.origin === 'publisher').length },
      { id: 'rule', label: 'Rule / SQL', count: graph.nodes.filter((n) => n.origin === 'rule').length },
      { id: 'model', label: 'Model / LLM', count: graph.nodes.filter((n) => n.origin === 'model').length },
      { id: 'third_party', label: '3rd-party', count: graph.nodes.filter((n) => n.origin === 'third_party').length },
      { id: 'human', label: 'Human override', count: graph.nodes.filter((n) => n.origin === 'human').length },
      { id: 'evidence', label: 'Evidence / audit', count: graph.nodes.filter((n) => n.role === 'evidence').length },
      { id: 'peer', label: '↔ Peer bridges', count: graph.nodes.filter((n) => n.peerBridges.length > 0).length },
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
        return lineage ? lineage.activeNodeIds.has(node.id) : node.id === focusedId;
      }
      // Full map hides query/family non-matches inside shelves, dims other lenses
      if (!nodeMatchesQuery(node)) return false;
      return true;
    },
    [focusedId, hasDiscoveryFilter, lineage, nodeMatchesAllFilters, nodeMatchesQuery, scopeMode],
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

  const recomputeCurves = useCallback(() => {
    const container = canvasRef.current;
    if (!container) return;
    const cRect = container.getBoundingClientRect();
    if (cRect.width === 0 || cRect.height === 0) return;

    const anchorFor = (nodeId: string, side: 'left' | 'right'): { x: number; y: number } | null => {
      const nodeEl = nodeElementsRef.current.get(nodeId);
      const node = graph.nodeById.get(nodeId);
      const targetEl =
        nodeEl ??
        (node?.layer === 'source' || node?.layer === 'extracted'
          ? shelfElementsRef.current.get(node.familyId)
          : undefined);
      if (!targetEl) return null;
      const r = targetEl.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      return {
        x: (side === 'right' ? r.right : r.left) - cRect.left,
        y: r.top + Math.min(26, r.height / 2) - cRect.top,
      };
    };

    const nextCurves: SvgCurve[] = [];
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
        if (lineage.activeEdgeIds.has(edge.id)) {
          state =
            edge.downstreamId === lineage.focusId || lineage.upstreamIds.has(edge.downstreamId)
              ? 'active-upstream'
              : 'active-downstream';
        } else {
          state = 'dimmed';
        }
      }

      if (sameCol && (state === 'dimmed' || state === 'normal')) continue;

      const p1 = anchorFor(edge.upstreamId, 'right');
      const p2 = anchorFor(edge.downstreamId, sameCol ? 'right' : 'left');
      if (!p1 || !p2) continue;

      let d: string;
      if (sameCol) {
        const bulge = Math.min(24, Math.max(12, Math.abs(p2.y - p1.y) * 0.16));
        d = `M ${p1.x} ${p1.y} C ${p1.x + bulge} ${p1.y}, ${p2.x + bulge} ${p2.y}, ${p2.x} ${p2.y}`;
      } else {
        const dx = Math.max(24, Math.abs(p2.x - p1.x) * 0.44);
        const dir = p2.x >= p1.x ? 1 : -1;
        d = `M ${p1.x} ${p1.y} C ${p1.x + dx * dir} ${p1.y}, ${p2.x - dx * dir} ${p2.y}, ${p2.x} ${p2.y}`;
      }

      nextCurves.push({ id: edge.id, d, kind: edge.kind, state });
    }

    nextCurves.sort((a, b) => {
      const rank = (s: SvgCurve['state']) => (s === 'dimmed' ? 0 : s === 'normal' ? 1 : 2);
      return rank(a.state) - rank(b.state);
    });
    setCurves(nextCurves);
  }, [
    activeLayerFilter,
    allowedKinds,
    graph,
    hasDiscoveryFilter,
    lineage,
    nodeMatchesAllFilters,
    normalizedQuery,
    selectedAssurance,
    selectedConcept,
    selectedFamily,
  ]);

  useLayoutEffect(() => {
    recomputeCurves();
  }, [
    recomputeCurves,
    scopeMode,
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

  const baseCurves = useMemo(
    () => curves.filter((c) => c.state === 'dimmed' || c.state === 'normal'),
    [curves],
  );
  const activeCurves = useMemo(
    () =>
      curves.filter(
        (c) =>
          c.state === 'active-upstream' ||
          c.state === 'active-downstream' ||
          c.state === 'active-concept',
      ),
    [curves],
  );

  const focusedNode = focusedId ? graph.nodeById.get(focusedId) : undefined;
  const focusedHierarchy = focusedId ? hierarchyItemById.get(focusedId) : undefined;
  const focusedLiveCache = focusedNode
    ? liveSamples[`${snapshot.identity.catalogSha256}:${focusedNode.id}`]
    : undefined;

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
    const isUpstream = lineage?.upstreamIds.has(node.id) ?? false;
    const isDownstream = lineage?.downstreamIds.has(node.id) ?? false;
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

    const classes = [
      'datamap-node',
      `layer-${node.layer}`,
      isTierHub ? 'is-tier-hub' : '',
      depth > 0 ? 'is-tier-child' : '',
      isFocused ? 'is-focused' : '',
      !isFocused && isUpstream ? 'is-upstream' : '',
      !isFocused && isDownstream ? 'is-downstream' : '',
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
            {(showModelTag || showHumanTag || showViewTag || showLiveTag) && (
              <span className="datamap-node-tags">
                {showLiveTag && (
                  <span className="datamap-node-tag live">
                    <span aria-hidden="true">● </span>Live
                  </span>
                )}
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
          <p className="eyebrow">Lineage &amp; architecture · L0–L4</p>
          <h1>{snapshot.title}</h1>
          <p className="datamap-hero-sub">
            Trace how raw files (<code>L0</code>) become normalized source tables (<code>L1</code>),
            extracted passages (<code>L2</code>), linked entities (<code>L3</code>), and answers (
            <code>L4</code>). Select any table to inspect its joins, sample rows, and fields.
          </p>
        </div>
      </div>

      {/* Composed Single-Bar Map Controls */}
      <div className="datamap-toolbar">
        <div className="datamap-toolbar-row">
          <div className="datamap-search">
            <span aria-hidden="true">⌕</span>
            <input
              type="search"
              aria-label="Filter data map tables, columns, and relationships"
              placeholder="Filter tables, columns, or join meanings…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <div className="datamap-toolbar-actions">
            <div className="datamap-scope-switch" role="group" aria-label="Map scope">
              <button
                type="button"
                aria-pressed={scopeMode === 'focused'}
                onClick={() => setScopeMode('focused')}
              >
                Focused lineage
              </button>
              <button
                type="button"
                aria-pressed={scopeMode === 'full'}
                onClick={() => setScopeMode('full')}
              >
                Full map ({graph.nodes.length})
              </button>
            </div>

            <button
              type="button"
              className="datamap-chip"
              aria-expanded={filtersOpen}
              aria-controls={filtersPanelId}
              aria-pressed={filtersOpen || activeFilterCount > 0}
              onClick={() => setFiltersOpen((v) => !v)}
            >
              <span>Filters</span>
              {activeFilterCount > 0 && (
                <span className="datamap-filter-badge">{activeFilterCount}</span>
              )}
              <span aria-hidden="true">{filtersOpen ? '▴' : '▾'}</span>
            </button>

            {(hasDiscoveryFilter || !showRelationships || !showRecipes) && (
              <button type="button" className="datamap-chip" onClick={resetAllFilters}>
                Reset
              </button>
            )}
          </div>
        </div>

        {/* Collapsible Faceted Filter Drawer */}
        <div id={filtersPanelId} className="datamap-filters-panel" hidden={!filtersOpen}>
            <div className="datamap-lens-bar" role="group" aria-label="Edge types">
              <span className="datamap-lens-label">Edge types</span>
              <button
                type="button"
                className="datamap-chip"
                aria-pressed={showRelationships}
                onClick={() => setShowRelationships((v) => !v)}
              >
                <span className="datamap-chip-swatch" aria-hidden="true" />
                Relationships ({relationshipCount})
              </button>
              {recipeEdgeCount > 0 && (
                <button
                  type="button"
                  className="datamap-chip"
                  aria-pressed={showRecipes}
                  onClick={() => setShowRecipes((v) => !v)}
                >
                  <span className="datamap-chip-swatch dashed" aria-hidden="true" />
                  SQL derivations ({recipeEdgeCount})
                </button>
              )}
            </div>

            {assuranceOptions.length > 1 && (
              <div className="datamap-lens-bar" role="group" aria-label="Origin and assurance">
                <span className="datamap-lens-label">Origin &amp; assurance</span>
                <button
                  type="button"
                  className="datamap-chip"
                  aria-pressed={!selectedAssurance}
                  onClick={() => setSelectedAssurance('')}
                >
                  All ({graph.nodes.length})
                </button>
                {assuranceOptions.map((opt) => (
                  <button
                    type="button"
                    key={opt.id}
                    className="datamap-chip"
                    aria-pressed={selectedAssurance === opt.id}
                    onClick={() => setSelectedAssurance(selectedAssurance === opt.id ? '' : opt.id)}
                  >
                    {opt.label} ({opt.count})
                  </button>
                ))}
              </div>
            )}

            {familyOptions.length > 1 && (
              <div className="datamap-lens-bar" role="group" aria-label="Source families">
                <span className="datamap-lens-label">Source family</span>
                <button
                  type="button"
                  className="datamap-chip"
                  aria-pressed={!selectedFamily}
                  onClick={() => setSelectedFamily('')}
                >
                  All
                </button>
                {familyOptions.map((fam) => (
                  <button
                    type="button"
                    key={fam.id}
                    className="datamap-chip"
                    aria-pressed={selectedFamily === fam.id}
                    onClick={() => setSelectedFamily(selectedFamily === fam.id ? '' : fam.id)}
                  >
                    {fam.label} ({fam.count})
                  </button>
                ))}
              </div>
            )}

            {sharedConcepts.length > 0 && (
              <div className="datamap-lens-bar" role="group" aria-label="Shared cross-table concepts">
                <span className="datamap-lens-label">Shared concepts</span>
                {visibleConcepts.map((concept) => (
                  <button
                    type="button"
                    key={concept.urn}
                    className="datamap-chip"
                    aria-pressed={selectedConcept === concept.urn}
                    title={concept.description || concept.urn}
                    onClick={() =>
                      setSelectedConcept(selectedConcept === concept.urn ? '' : concept.urn)
                    }
                  >
                    {concept.shortName} ({concept.datasetIds.length})
                  </button>
                ))}
                {sharedConcepts.length > CONCEPT_PREVIEW_LIMIT && (
                  <button
                    type="button"
                    className="datamap-chip"
                    onClick={() => setShowAllConcepts((v) => !v)}
                  >
                    {showAllConcepts
                      ? 'Show fewer'
                      : `+${sharedConcepts.length - CONCEPT_PREVIEW_LIMIT} more`}
                  </button>
                )}
              </div>
            )}
        </div>

        {/* Active Filter Pills Summary */}
        {(hasDiscoveryFilter || !showRelationships || !showRecipes) && (
          <div className="datamap-active-pills" role="group" aria-label="Active filters">
            {activeLayerFilter && (
              <button
                type="button"
                className="datamap-active-pill"
                onClick={() => onSelectLayerFilter('')}
              >
                Layer: {LAYER_META[activeLayerFilter].shortLabel} ×
              </button>
            )}
            {selectedAssuranceLabel && (
              <button
                type="button"
                className="datamap-active-pill"
                onClick={() => setSelectedAssurance('')}
              >
                Origin: {selectedAssuranceLabel} ×
              </button>
            )}
            {selectedFamilyLabel && (
              <button
                type="button"
                className="datamap-active-pill"
                onClick={() => setSelectedFamily('')}
              >
                Family: {selectedFamilyLabel} ×
              </button>
            )}
            {selectedConceptLabel && (
              <button
                type="button"
                className="datamap-active-pill"
                onClick={() => setSelectedConcept('')}
              >
                Concept: {selectedConceptLabel} ×
              </button>
            )}
            {normalizedQuery && (
              <button
                type="button"
                className="datamap-active-pill"
                onClick={() => setQuery('')}
              >
                Search: “{query.trim()}” ×
              </button>
            )}
            {!showRelationships && (
              <button
                type="button"
                className="datamap-active-pill"
                onClick={() => setShowRelationships(true)}
              >
                Relationships hidden ×
              </button>
            )}
            {!showRecipes && recipeEdgeCount > 0 && (
              <button
                type="button"
                className="datamap-active-pill"
                onClick={() => setShowRecipes(true)}
              >
                SQL derivations hidden ×
              </button>
            )}
          </div>
        )}
      </div>

      {/* Scope Banner when viewing Focused Lineage on large maps */}
      {scopeMode === 'focused' && !hasDiscoveryFilter && graph.nodes.length > visibleCanvasCount && (
        <div className="datamap-scope-banner">
          <span>
            Focused on <strong>{focusedNode?.title ?? 'selected table'}</strong> · showing{' '}
            {visibleCanvasCount} of {graph.nodes.length} tables across L0–L4
          </span>
          <button
            type="button"
            className="datamap-scope-banner-btn"
            onClick={() => setScopeMode('full')}
          >
            +{graph.nodes.length - visibleCanvasCount} other tables — Show full map
          </button>
        </div>
      )}

      {/* Viewport-Bounded Split Workbench: Scrollable 5-Layer Canvas + Sticky Right Inspector */}
      <div className="datamap-workbench">
        <div
          className="datamap-canvas-scroll"
          ref={scrollContainerRef}
          tabIndex={0}
          role="region"
          aria-label="Data map lineage canvas"
          onScroll={recomputeCurves}
        >
          <div className="datamap-canvas" ref={canvasRef}>
            {/* Base (dimmed/normal) curves sit behind cards */}
            <svg className="datamap-svg-overlay datamap-svg-base" aria-hidden="true">
              {baseCurves.map((curve) => (
                <path
                  key={curve.id}
                  d={curve.d}
                  className={`datamap-edge-path kind-${curve.kind} ${curve.state}`}
                />
              ))}
            </svg>

            <div className="datamap-columns">
              {LAYER_ORDER.map((layer) => {
                const meta = LAYER_META[layer];
                const layerItems = hierarchicalByLayer[layer];
                const totalInLayer = graph.byLayer[layer].length;
                const isLayerActive = activeLayerFilter === layer;
                const visibleInLayer =
                  layer === 'source' && graph.familiesInSource.length > 1
                    ? sourceShelves.reduce((acc, s) => acc + s.items.length, 0)
                    : layer === 'extracted' && graph.familiesInExtracted.length > 1
                      ? extractedShelves.reduce((acc, s) => acc + s.items.length, 0)
                      : layerItems.length;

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
                );
              })}
            </div>

            {/* Active highlighted lineage/concept curves render cleanly above cards */}
            <svg className="datamap-svg-overlay datamap-svg-active" aria-hidden="true">
              <defs>
                <marker
                  id="dm-arrow-up"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#1d496b" />
                </marker>
                <marker
                  id="dm-arrow-down"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="currentColor" />
                </marker>
                <marker
                  id="dm-arrow-concept"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="5"
                  markerHeight="5"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#4b337a" />
                </marker>
              </defs>
              {activeCurves.map((curve) => (
                <path
                  key={curve.id}
                  d={curve.d}
                  className={`datamap-edge-path kind-${curve.kind} ${curve.state}`}
                  markerEnd={
                    curve.state === 'active-upstream'
                      ? 'url(#dm-arrow-up)'
                      : curve.state === 'active-downstream'
                        ? 'url(#dm-arrow-down)'
                        : curve.state === 'active-concept'
                          ? 'url(#dm-arrow-concept)'
                          : undefined
                  }
                />
              ))}
            </svg>
          </div>
        </div>

        {/* Sticky Right-Hand Inspector Drawer */}
        <aside className="datamap-inspector" aria-label="Selected dataset lineage and sample preview">
          {focusedNode ? (
            <div className="datamap-inspector-inner">
              <div className="datamap-inspector-head">
                <div className="dataset-heading-eyebrow-row">
                  <LayerPill layer={focusedNode.layer} />
                  {focusedNode.familyLabel && (
                    <span className="eyebrow">{focusedNode.familyLabel}</span>
                  )}
                  {focusedHierarchy &&
                    focusedHierarchy.depth === 0 &&
                    focusedHierarchy.intraDescendantCount > 0 && (
                      <span className="datamap-role-badge hub">
                        <span aria-hidden="true">★ </span>Tier hub · feeds{' '}
                        {focusedHierarchy.intraDescendantCount}
                      </span>
                    )}
                  {focusedHierarchy &&
                    focusedHierarchy.depth > 0 &&
                    focusedHierarchy.parentNode && (
                      <span className="datamap-role-badge child">
                        <span aria-hidden="true">↳ </span>Child of {focusedHierarchy.parentNode.title}
                      </span>
                    )}
                </div>
                <h2>{focusedNode.title}</h2>
                <p className="datamap-inspector-alias">
                  {focusedNode.alias} · {focusedNode.physicalKind}
                  {focusedNode.role ? ` · ${focusedNode.role}` : ''}
                  {focusedNode.origin ? ` · ${focusedNode.origin}` : ''}
                </p>

                <div className="datamap-inspector-actions">
                  <button
                    type="button"
                    className="button primary"
                    onClick={() => onOpenDataset(focusedNode.id, 'Overview')}
                  >
                    Open dataset →
                  </button>
                  {focusedNode.accessState === 'available' && (
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => onOpenDataset(focusedNode.id, 'Data')}
                    >
                      View connected records
                    </button>
                  )}
                </div>
              </div>

              <div className="datamap-inspector-tabs" role="tablist" aria-label="Inspector details">
                <button
                  ref={tabLineageRef}
                  id={tabLineageId}
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'lineage'}
                  aria-controls={panelLineageId}
                  tabIndex={inspectorTab === 'lineage' ? 0 : -1}
                  onClick={() => setInspectorTab('lineage')}
                  onKeyDown={(e) => {
                    if (
                      e.key === 'ArrowRight' ||
                      e.key === 'ArrowLeft' ||
                      e.key === 'End'
                    ) {
                      e.preventDefault();
                      setInspectorTab('schema');
                      tabSchemaRef.current?.focus();
                    } else if (e.key === 'Home') {
                      e.preventDefault();
                      setInspectorTab('lineage');
                      tabLineageRef.current?.focus();
                    }
                  }}
                >
                  Lineage &amp; joins
                </button>
                <button
                  ref={tabSchemaRef}
                  id={tabSchemaId}
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'schema'}
                  aria-controls={panelSchemaId}
                  tabIndex={inspectorTab === 'schema' ? 0 : -1}
                  onClick={() => setInspectorTab('schema')}
                  onKeyDown={(e) => {
                    if (
                      e.key === 'ArrowLeft' ||
                      e.key === 'ArrowRight' ||
                      e.key === 'Home'
                    ) {
                      e.preventDefault();
                      setInspectorTab('lineage');
                      tabLineageRef.current?.focus();
                    } else if (e.key === 'End') {
                      e.preventDefault();
                      setInspectorTab('schema');
                      tabSchemaRef.current?.focus();
                    }
                  }}
                >
                  Sample &amp; schema ({focusedNode.fieldCount})
                </button>
              </div>

              <div
                id={panelLineageId}
                className="datamap-inspector-body"
                role="tabpanel"
                aria-labelledby={tabLineageId}
                tabIndex={inspectorTab === 'lineage' ? 0 : -1}
                hidden={inspectorTab !== 'lineage'}
              >
                  <p className="datamap-inspector-purpose">
                    {focusedNode.purpose ||
                      focusedNode.rowMeaning ||
                      'Select Open dataset to inspect full contract metadata and checks.'}
                  </p>

                  {focusedNode.rowMeaning && focusedNode.rowMeaning !== focusedNode.purpose && (
                    <p className="datamap-hop-meaning">
                      <strong>One row:</strong> {focusedNode.rowMeaning}
                    </p>
                  )}

                  {focusedNode.model && (
                    <div className="datamap-model-card">
                      <strong>Model provenance:</strong>{' '}
                      <code>
                        {focusedNode.model.id}@{focusedNode.model.version}
                      </code>
                      {focusedNode.model.review && (
                        <span> · review: {focusedNode.model.review}</span>
                      )}
                      {focusedNode.model.configurationSha256 && (
                        <span>
                          {' '}
                          · config <code>{focusedNode.model.configurationSha256.slice(0, 10)}…</code>
                        </span>
                      )}
                    </div>
                  )}

                  {focusedNode.operationalLoops.length > 0 && (
                    <div className="datamap-loop-wrap">
                      {focusedNode.operationalLoops.map((loop) => (
                        <button
                          type="button"
                          key={loop.targetId}
                          className="datamap-loop-badge"
                          onClick={() => selectNode(loop.targetId, true)}
                        >
                          <span aria-hidden="true">↺ </span>Operational loop → {loop.targetTitle}
                        </button>
                      ))}
                    </div>
                  )}

                  {focusedNode.concepts.length > 0 && (
                    <div className="datamap-inspector-section">
                      <h3>Shared concepts ({focusedNode.concepts.length})</h3>
                      <div className="datamap-key-list">
                        {focusedNode.concepts.map((urn) => {
                          const short = urn.split(':').pop() || urn;
                          return (
                            <button
                              type="button"
                              key={urn}
                              className="datamap-chip"
                              aria-pressed={selectedConcept === urn}
                              onClick={() =>
                                setSelectedConcept(selectedConcept === urn ? '' : urn)
                              }
                            >
                              {short}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {focusedNode.peerBridges.length > 0 && (
                    <div className="datamap-inspector-section">
                      <h3>
                        <span>
                          <span aria-hidden="true">↔ </span>Cross-catalog peer bridges
                        </span>
                        <span>{focusedNode.peerBridges.length}</span>
                      </h3>
                      <div className="datamap-hop-list">
                        {focusedNode.peerBridges.map((bridge) => (
                          <div key={bridge.id} className="datamap-hop-item">
                            <div className="datamap-hop-top">
                              <strong>
                                {bridge.peerCatalogLabel}
                                {bridge.peerDataset ? ` · ${bridge.peerDataset}` : ''}
                              </strong>
                              <span className="datamap-key-pill">external peer</span>
                            </div>
                            <span className="datamap-hop-keys">
                              {bridge.sourceFields}
                              {bridge.peerKeyFields ? ` ↔ ${bridge.peerKeyFields}` : ''}
                            </span>
                            <p className="datamap-hop-meaning">{bridge.meaning}</p>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="datamap-inspector-section">
                    <h3>
                      <span>
                        <span aria-hidden="true">← </span>Upstream sources
                      </span>
                      <span>{lineage?.directUpstreamEdges.length ?? 0} direct</span>
                    </h3>
                    {lineage && lineage.directUpstreamEdges.length > 0 ? (
                      <div className="datamap-hop-list">
                        {lineage.directUpstreamEdges.map((edge) => {
                          const peer = graph.nodeById.get(edge.upstreamId);
                          if (!peer) return null;
                          return (
                            <InspectorHop
                              key={edge.id}
                              edge={edge}
                              peer={peer}
                              onFocus={() => selectNode(peer.id, true)}
                            />
                          );
                        })}
                      </div>
                    ) : (
                      <p className="datamap-hop-meaning">
                        Foundational root table (no upstream inputs).
                      </p>
                    )}
                  </div>

                  <div className="datamap-inspector-section">
                    <h3>
                      <span>
                        <span aria-hidden="true">→ </span>Downstream dependents
                      </span>
                      <span>{lineage?.directDownstreamEdges.length ?? 0} direct</span>
                    </h3>
                    {lineage && lineage.directDownstreamEdges.length > 0 ? (
                      <div className="datamap-hop-list">
                        {lineage.directDownstreamEdges.map((edge) => {
                          const peer = graph.nodeById.get(edge.downstreamId);
                          if (!peer) return null;
                          return (
                            <InspectorHop
                              key={edge.id}
                              edge={edge}
                              peer={peer}
                              onFocus={() => selectNode(peer.id, true)}
                            />
                          );
                        })}
                      </div>
                    ) : (
                      <p className="datamap-hop-meaning">
                        Leaf view (no downstream dependents).
                      </p>
                    )}
                  </div>
              </div>

              <div
                id={panelSchemaId}
                className="datamap-inspector-body datamap-sample-pane"
                role="tabpanel"
                aria-labelledby={tabSchemaId}
                tabIndex={inspectorTab === 'schema' ? 0 : -1}
                hidden={inspectorTab !== 'schema'}
              >
                  <div className="datamap-sample-header">
                    <p className="datamap-hop-meaning">
                      {isLiveSample
                        ? `Showing ${inspectorSampleRows.length}${focusedLiveCache?.total ? ` of ${focusedLiveCache.total}` : ''} live rows.`
                        : focusedLiveCache?.loading
                          ? 'Reading live sample rows…'
                          : 'Illustrative rows from declared column examples.'}
                    </p>
                    <span className={`datamap-sample-badge ${isLiveSample ? 'live' : 'schema'}`}>
                      <span aria-hidden="true">{isLiveSample ? '● ' : '◇ '}</span>
                      {isLiveSample ? 'Connected Parquet' : 'Schema examples'}
                    </span>
                  </div>

                  {inspectorSampleRows.length > 0 && focusedNode.columns.length > 0 && (
                    <div
                      className="datamap-sample-table-wrap"
                      tabIndex={0}
                      role="region"
                      aria-label="Sample data rows"
                    >
                      <table className="datamap-sample-table">
                        <caption className="sr-only">
                          Sample rows for {focusedNode.title}
                        </caption>
                        <thead>
                          <tr>
                            {focusedNode.columns.slice(0, 8).map((col) => (
                              <th key={col.name} scope="col">
                                <span>
                                  {col.isPrimaryKey && <span aria-hidden="true">🔑 </span>}
                                  {col.name}
                                  {col.isPrimaryKey && <span className="sr-only"> (primary key)</span>}
                                </span>
                                <small>{col.typeLabel}</small>
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {inspectorSampleRows.map((row, idx) => (
                            <tr key={idx}>
                              {focusedNode.columns.slice(0, 8).map((col) => (
                                <td key={col.name}>
                                  <code>{row[col.name] ?? '—'}</code>
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {focusedNode.columns.length > 6 && (
                    <input
                      type="search"
                      className="datamap-col-filter"
                      aria-label="Filter columns"
                      placeholder={`Filter ${focusedNode.columns.length} columns…`}
                      value={columnFilter}
                      onChange={(e) => setColumnFilter(e.target.value)}
                    />
                  )}

                  <div
                    className="datamap-schema-list-wrap"
                    tabIndex={0}
                    role="region"
                    aria-label="Column schema dictionary"
                  >
                    <table className="datamap-schema-table">
                      <caption className="sr-only">
                        Column schema dictionary for {focusedNode.title}
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Column</th>
                          <th scope="col">Type</th>
                          <th scope="col">Role</th>
                          <th scope="col">Sample / Description</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visibleColumns.map((col) => {
                          const liveVals = focusedLiveCache?.rows
                            ?.map((r) => r[col.name])
                            .filter(Boolean)
                            .slice(0, 2);
                          const samples =
                            liveVals && liveVals.length > 0
                              ? liveVals
                              : col.formattedExamples.slice(0, 2);
                          return (
                            <tr key={col.name}>
                              <td>
                                <code>
                                  <strong>{col.name}</strong>
                                </code>
                              </td>
                              <td>
                                <span className="datamap-key-pill">{col.typeLabel}</span>
                              </td>
                              <td>
                                {col.isPrimaryKey
                                  ? 'PK'
                                  : col.required
                                    ? 'Req'
                                    : 'Opt'}
                              </td>
                              <td>
                                {samples.length > 0 && (
                                  <code className="datamap-col-sample">{samples.join(' · ')}</code>
                                )}
                                {col.description && (
                                  <span className="datamap-col-desc">{col.description}</span>
                                )}
                                {samples.length === 0 && !col.description && (
                                  <span className="muted">—</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                        {visibleColumns.length === 0 && (
                          <tr>
                            <td colSpan={4} className="muted">
                              No columns match “{columnFilter}”.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
              </div>
            </div>
          ) : (
            <p className="muted">
              Select any table on the map to inspect its lineage, sample rows, and columns.
            </p>
          )}
        </aside>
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

function InspectorHop({
  edge,
  peer,
  onFocus,
}: {
  edge: DataMapEdge;
  peer: DataMapNode;
  onFocus: () => void;
}) {
  return (
    <div className="datamap-hop-item">
      <div className="datamap-hop-top">
        <button type="button" onClick={onFocus}>
          {peer.title}
        </button>
        <LayerPill layer={peer.layer} compact />
      </div>
      <span className="datamap-hop-keys">
        {edge.kind === 'recipe'
          ? `SQL derivation (${edge.match || 'sql'})`
          : `${edge.upstreamFields} ← ${edge.downstreamFields} · ${edge.cardinality}`}
      </span>
      <p className="datamap-hop-meaning">{edge.meaning}</p>
    </div>
  );
}
