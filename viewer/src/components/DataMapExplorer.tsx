import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CatalogSnapshot, ReadRequest, ReadResult } from '../domain/types';
import { request } from '../lib/client';
import { releaseFor, selectedVersion, textValue, versionsOf } from '../lib/display';
import {
  LAYER_META,
  LAYER_ORDER,
  arrangeHierarchicalGroup,
  buildDataMapGraph,
  computeLineageNeighborhood,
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

const DEFAULT_SHELF_LIMIT = 14;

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
}: {
  snapshot: CatalogSnapshot;
  initialDatasetId?: string;
  activeLayerFilter: LayerId | '';
  onSelectLayerFilter: (layer: LayerId | '') => void;
  onOpenDataset: (datasetId: string, tab?: 'Overview' | 'Data' | 'Connections') => void;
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
    // Prefer a foundational root/hub node so the user immediately sees upstream->downstream flow
    const ranked = [...graph.nodes].sort((a, b) => {
      const degDiff = (degreeById.get(b.id) ?? 0) - (degreeById.get(a.id) ?? 0);
      if (degDiff !== 0) return degDiff;
      return LAYER_ORDER.indexOf(a.layer) - LAYER_ORDER.indexOf(b.layer);
    });
    return ranked[0]?.id ?? '';
  }, [graph, degreeById, initialDatasetId]);

  const [focusedId, setFocusedId] = useState<string>(defaultFocusId);
  const [query, setQuery] = useState('');
  const [selectedFamily, setSelectedFamily] = useState('');
  const [selectedConcept, setSelectedConcept] = useState('');
  const [selectedAssurance, setSelectedAssurance] = useState('');
  const [showRelationships, setShowRelationships] = useState(true);
  const [showRecipes, setShowRecipes] = useState(true);
  const [expandedShelves, setExpandedShelves] = useState<Record<string, boolean>>({});
  const [collapsedShelves, setCollapsedShelves] = useState<Record<string, boolean>>({});
  const [ledgerTransition, setLedgerTransition] = useState<string>('all');
  const [ledgerLimit, setLedgerLimit] = useState(50);

  // Cache live connected Parquet sample rows keyed by `${catalogSha256}:${datasetId}`
  const [liveSamples, setLiveSamples] = useState<
    Record<string, { rows: Record<string, string>[]; total?: number; loading?: boolean }>
  >({});

  useEffect(() => {
    if (focusedId && graph.nodeById.has(focusedId)) return;
    setFocusedId(defaultFocusId);
  }, [defaultFocusId, focusedId, graph]);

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

  const activeConceptObj = useMemo(
    () => graph.concepts.find((c) => c.urn === selectedConcept),
    [graph.concepts, selectedConcept],
  );
  const conceptNodeIds = useMemo(
    () => new Set(activeConceptObj?.datasetIds ?? []),
    [activeConceptObj],
  );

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

  // Hierarchical arrangement across all 5 layers (L0 -> L4)
  const hierarchicalByLayer = useMemo(() => {
    return {
      original: arrangeHierarchicalGroup(graph.byLayer.original.filter(nodeMatchesQuery), graph),
      source: arrangeHierarchicalGroup(graph.byLayer.source.filter(nodeMatchesQuery), graph),
      extracted: arrangeHierarchicalGroup(graph.byLayer.extracted.filter(nodeMatchesQuery), graph),
      linked: arrangeHierarchicalGroup(graph.byLayer.linked.filter(nodeMatchesQuery), graph),
      answers: arrangeHierarchicalGroup(graph.byLayer.answers.filter(nodeMatchesQuery), graph),
    };
  }, [graph, nodeMatchesQuery]);

  // Group multi-product L1 Source and L2 Extracted nodes into ODPS Family shelves
  const buildShelves = useCallback(
    (layerNodes: DataMapNode[], filterBySelectedFamily: boolean) => {
      const groups = new Map<string, { id: string; label: string; nodes: DataMapNode[] }>();
      for (const node of layerNodes) {
        if (filterBySelectedFamily && selectedFamily && node.familyId !== selectedFamily) continue;
        if (!nodeMatchesQuery(node)) continue;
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
    [graph, selectedFamily, nodeMatchesQuery],
  );

  const sourceShelves = useMemo(
    () => buildShelves(graph.byLayer.source, true),
    [buildShelves, graph.byLayer.source],
  );
  const extractedShelves = useMemo(
    () => buildShelves(graph.byLayer.extracted, false),
    [buildShelves, graph.byLayer.extracted],
  );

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
      const sameCol = edge.fromLayer === edge.toLayer;

      let state: SvgCurve['state'] = 'normal';
      if (selectedConcept) {
        state =
          conceptNodeIds.has(edge.upstreamId) && conceptNodeIds.has(edge.downstreamId)
            ? 'active-concept'
            : 'dimmed';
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

      // Intra-tier hierarchy is already depicted via explicit tree rails inside each column;
      // only draw same-column arcs when active in the focused lineage so cross-tier gutters stay crisp!
      if (sameCol && (state === 'dimmed' || state === 'normal')) continue;

      const p1 = anchorFor(edge.upstreamId, 'right');
      const p2 = anchorFor(edge.downstreamId, sameCol ? 'right' : 'left');
      if (!p1 || !p2) continue;

      let d: string;
      if (sameCol) {
        const bulge = Math.min(26, Math.max(14, Math.abs(p2.y - p1.y) * 0.18));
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
  }, [graph, allowedKinds, lineage, selectedConcept, conceptNodeIds]);

  useLayoutEffect(() => {
    recomputeCurves();
  }, [
    recomputeCurves,
    expandedShelves,
    collapsedShelves,
    query,
    selectedFamily,
    activeLayerFilter,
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

  const focusedNode = focusedId ? graph.nodeById.get(focusedId) : undefined;
  const focusedHierarchy = focusedId ? hierarchyItemById.get(focusedId) : undefined;
  const focusedLiveCache = focusedNode
    ? liveSamples[`${snapshot.identity.catalogSha256}:${focusedNode.id}`]
    : undefined;

  const relationshipCount = graph.edges.filter((e) => e.kind === 'relationship').length;
  const recipeEdgeCount = graph.edges.filter((e) => e.kind === 'recipe').length;

  const filteredLedgerEdges = useMemo(() => {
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
      if (!normalizedQuery) return true;
      const up = graph.nodeById.get(edge.upstreamId);
      const down = graph.nodeById.get(edge.downstreamId);
      return (
        (up?.title.toLowerCase().includes(normalizedQuery) ?? false) ||
        (down?.title.toLowerCase().includes(normalizedQuery) ?? false) ||
        edge.sourceFields.toLowerCase().includes(normalizedQuery) ||
        edge.targetFields.toLowerCase().includes(normalizedQuery) ||
        edge.meaning.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [graph, allowedKinds, ledgerTransition, normalizedQuery]);

  function renderHierarchicalNode(item: HierarchicalNodeItem) {
    const { node, depth, isLastSibling, intraDescendantCount } = item;
    const isFocused = focusedId === node.id;
    const isUpstream = lineage?.upstreamIds.has(node.id) ?? false;
    const isDownstream = lineage?.downstreamIds.has(node.id) ?? false;
    const isConceptMatch = selectedConcept ? conceptNodeIds.has(node.id) : false;
    const isAssuranceMatch = selectedAssurance ? assuranceMatchesNode(node) : false;
    const isDimmed = selectedAssurance
      ? !isAssuranceMatch
      : selectedConcept
        ? !isConceptMatch
        : activeLayerFilter
          ? node.layer !== activeLayerFilter && !isFocused && !isUpstream && !isDownstream
          : Boolean(lineage && !lineage.activeNodeIds.has(node.id) && graph.edges.length > 0);

    const isTierHub = depth === 0 && (intraDescendantCount > 0 || item.totalDownstreamCount >= 3);
    const description = node.purpose || node.rowMeaning;

    const classes = [
      'datamap-node',
      `layer-${node.layer}`,
      isTierHub ? 'is-tier-hub' : '',
      depth > 0 ? 'is-tier-child' : '',
      isFocused ? 'is-focused' : '',
      !isFocused && isUpstream ? 'is-upstream' : '',
      !isFocused && isDownstream ? 'is-downstream' : '',
      isConceptMatch || isAssuranceMatch ? 'is-concept-match' : '',
      isDimmed ? 'is-dimmed' : '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div
        key={node.id}
        className={`datamap-tree-item depth-${depth} ${isLastSibling ? 'is-last' : ''}`}
      >
        {depth > 0 && (
          <span className="datamap-tree-rail" aria-hidden="true">
            {isLastSibling ? '└─' : '├─'}
          </span>
        )}
        <div ref={(el) => setNodeRef(node.id, el)} className={classes}>
          <button
            type="button"
            className="datamap-node-main"
            aria-pressed={isFocused}
            onClick={() => setFocusedId(node.id)}
          >
            <span className="datamap-node-title">{node.title}</span>
            {description && (
              <span className="datamap-node-desc" title={description}>
                {description}
              </span>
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

  function renderFamilyShelves(
    shelves: { id: string; label: string; items: HierarchicalNodeItem[] }[],
    emptyText: string,
  ) {
    if (shelves.length === 0) {
      return <p className="muted">{emptyText}</p>;
    }
    return shelves.map((shelf) => {
      const isCollapsed = !!collapsedShelves[shelf.id];
      const isExpanded = !!expandedShelves[shelf.id] || Boolean(normalizedQuery);
      const visibleItems = isExpanded
        ? shelf.items
        : shelf.items.filter(
            (item, idx) =>
              idx < DEFAULT_SHELF_LIMIT ||
              (lineage?.activeNodeIds.has(item.node.id) ?? false) ||
              (selectedConcept ? conceptNodeIds.has(item.node.id) : false) ||
              (selectedAssurance ? assuranceMatchesNode(item.node) : false),
          );
      const hiddenCount = shelf.items.length - visibleItems.length;

      return (
        <div
          key={shelf.id}
          className="datamap-family-shelf"
          ref={(el) => setShelfRef(shelf.id, el)}
        >
          <button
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
              {isCollapsed ? '▸ ' : '▾ '}
              {shelf.label}
            </span>
            <span className="datamap-family-count">{shelf.items.length}</span>
          </button>
          {!isCollapsed && (
            <>
              {visibleItems.map(renderHierarchicalNode)}
              {hiddenCount > 0 && (
                <button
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
                shelf.items.length > DEFAULT_SHELF_LIMIT && (
                  <button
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

  return (
    <section className="datamap-page" aria-label="Data map and layer lineage">
      <div className="datamap-hero">
        <div>
          <p className="eyebrow">5-layer architecture (L0–L4), epistemic assurance &amp; peer lineage</p>
          <h1>{snapshot.title}</h1>
          <p className="datamap-hero-sub">
            Tables flow <strong>left-to-right across L0 → L4</strong> — raw byte custody (
            <code>L0</code>), 1:1 normalized publisher feeds (<code>L1</code>), segmented &amp;
            extracted readings/sections (<code>L2</code>), cross-source canonical entities &amp;
            human overrides (<code>L3</code>), and SQL answers &amp; grounded LLM briefs (
            <code>L4</code>) — and <strong>top-to-bottom by causal derivation</strong> within each
            tier.
          </p>
        </div>
        <div className="datamap-metrics" aria-label="Data map summary">
          <div className="datamap-metric">
            <strong>{graph.nodes.length}</strong>
            <span>Datasets</span>
          </div>
          <div className="datamap-metric">
            <strong>{relationshipCount}</strong>
            <span>Relationships</span>
          </div>
          {recipeEdgeCount > 0 && (
            <div className="datamap-metric">
              <strong>{recipeEdgeCount}</strong>
              <span>SQL derivations</span>
            </div>
          )}
          {graph.externalRelationships.length > 0 && (
            <div className="datamap-metric">
              <strong>{graph.externalRelationships.length}</strong>
              <span>Peer bridges</span>
            </div>
          )}
          {graph.concepts.length > 0 && (
            <div className="datamap-metric">
              <strong>{graph.concepts.length}</strong>
              <span>Shared concepts</span>
            </div>
          )}
        </div>
      </div>

      {/* 4-Stratum Architecture Strip */}
      <div className="datamap-strata-strip" role="group" aria-label="Architectural layers">
        {LAYER_ORDER.map((layer) => {
          const meta = LAYER_META[layer];
          const count = graph.byLayer[layer].length;
          const pressed = activeLayerFilter === layer;
          return (
            <button
              key={layer}
              className={`stratum-card layer-${layer}`}
              aria-pressed={pressed}
              onClick={() => onSelectLayerFilter(pressed ? '' : layer)}
            >
              <span className="stratum-card-top">
                <LayerPill layer={layer} />
                <span className="stratum-card-count">
                  {count} {count === 1 ? 'table' : 'tables'}
                </span>
              </span>
              <span className="stratum-card-title">{meta.title}</span>
              <span className="stratum-card-rule">{meta.rule}</span>
            </button>
          );
        })}
      </div>

      {/* Interactive Search, Edge Toggles, L1 Source Families & Shared Concepts */}
      <div className="datamap-toolbar">
        <div className="datamap-toolbar-row">
          <div className="datamap-search">
            <span aria-hidden="true">⌕</span>
            <input
              type="search"
              aria-label="Filter data map tables, columns, and relationships"
              placeholder="Filter tables, descriptions, column names, or join meanings…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="datamap-edge-toggles" role="group" aria-label="Map display options">
            <button
              className="datamap-chip"
              aria-pressed={showRelationships}
              onClick={() => setShowRelationships((v) => !v)}
            >
              <span className="datamap-chip-swatch" aria-hidden="true" />
              Relationships ({relationshipCount})
            </button>
            {recipeEdgeCount > 0 && (
              <button
                className="datamap-chip"
                aria-pressed={showRecipes}
                onClick={() => setShowRecipes((v) => !v)}
              >
                <span className="datamap-chip-swatch dashed" aria-hidden="true" />
                SQL derivations ({recipeEdgeCount})
              </button>
            )}
            {(activeLayerFilter ||
              selectedFamily ||
              selectedConcept ||
              selectedAssurance ||
              query) && (
              <button
                className="datamap-chip"
                onClick={() => {
                  onSelectLayerFilter('');
                  setSelectedFamily('');
                  setSelectedConcept('');
                  setSelectedAssurance('');
                  setQuery('');
                }}
              >
                Reset map filters
              </button>
            )}
          </div>
        </div>

        {assuranceOptions.length > 1 && (
          <div className="datamap-lens-bar" role="group" aria-label="Origin and assurance lens">
            <span className="datamap-lens-label">Origin &amp; assurance</span>
            <button
              className="datamap-chip"
              aria-pressed={!selectedAssurance}
              onClick={() => setSelectedAssurance('')}
            >
              All ({graph.nodes.length})
            </button>
            {assuranceOptions.map((opt) => (
              <button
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

        {graph.familiesInSource.length > 1 && (
          <div className="datamap-lens-bar" role="group" aria-label="L1 source families">
            <span className="datamap-lens-label">L1 source families</span>
            <button
              className="datamap-chip"
              aria-pressed={!selectedFamily}
              onClick={() => setSelectedFamily('')}
            >
              All ({graph.byLayer.source.length})
            </button>
            {graph.familiesInSource.map((fam) => (
              <button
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

        {graph.concepts.length > 0 && (
          <div className="datamap-lens-bar" role="group" aria-label="Shared cross-layer concepts">
            <span className="datamap-lens-label">Shared concept lens</span>
            {graph.concepts.slice(0, 12).map((concept) => (
              <button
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
          </div>
        )}
      </div>

      {/* 4-Column Hierarchical Flow Canvas */}
      <div className="datamap-workbench">
        <div className="datamap-canvas-scroll" onScroll={recomputeCurves}>
          <div className="datamap-canvas" ref={canvasRef}>
            <svg className="datamap-svg-overlay" aria-hidden="true">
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
              </defs>
              {curves.map((curve) => (
                <path
                  key={curve.id}
                  d={curve.d}
                  className={`datamap-edge-path kind-${curve.kind} ${curve.state}`}
                  markerEnd={
                    curve.state === 'active-upstream'
                      ? 'url(#dm-arrow-up)'
                      : curve.state === 'active-downstream'
                        ? 'url(#dm-arrow-down)'
                        : undefined
                  }
                />
              ))}
            </svg>

            <div className="datamap-columns">
              {LAYER_ORDER.map((layer) => {
                const meta = LAYER_META[layer];
                const layerItems = hierarchicalByLayer[layer];
                return (
                  <div key={layer} className="datamap-column" data-layer={layer}>
                    <div className="datamap-column-header">
                      <LayerPill layer={layer} />
                      <span className="datamap-family-count">{layerItems.length}</span>
                    </div>

                    {layer === 'source' && graph.familiesInSource.length > 1 ? (
                      renderFamilyShelves(sourceShelves, 'No L1 tables match this filter.')
                    ) : layer === 'extracted' && graph.familiesInExtracted.length > 1 ? (
                      renderFamilyShelves(extractedShelves, 'No L2 tables match this filter.')
                    ) : layerItems.length > 0 ? (
                      layerItems.map(renderHierarchicalNode)
                    ) : (
                      <p className="muted">No {meta.code} tables in this catalog.</p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Selected Dataset Deep-Dive: Hierarchy, Lineage, Sample Records & Full Column Schema */}
        <aside className="datamap-inspector" aria-label="Selected dataset lineage and sample preview">
          {focusedNode ? (
            <div className="datamap-inspector-grid">
              {/* Pane 1: Identity, Hierarchy Position & Upstream/Downstream Hops */}
              <div className="datamap-inspector-col">
                <div>
                  <div className="dataset-heading-eyebrow-row">
                    <LayerPill layer={focusedNode.layer} />
                    {focusedNode.familyLabel && (
                      <span className="eyebrow">{focusedNode.familyLabel}</span>
                    )}
                    {focusedHierarchy && focusedHierarchy.depth === 0 && focusedHierarchy.intraDescendantCount > 0 && (
                      <span className="datamap-role-badge hub">
                        ★ Tier hub · feeds {focusedHierarchy.intraDescendantCount}
                      </span>
                    )}
                    {focusedHierarchy && focusedHierarchy.depth > 0 && focusedHierarchy.parentNode && (
                      <span className="datamap-role-badge child">
                        ↳ Child of {focusedHierarchy.parentNode.title}
                      </span>
                    )}
                  </div>
                  <h2>{focusedNode.title}</h2>
                  <p className="datamap-inspector-alias">
                    {focusedNode.alias} · {focusedNode.physicalKind}
                    {focusedNode.role ? ` · role: ${focusedNode.role}` : ''}
                    {focusedNode.origin ? ` · origin: ${focusedNode.origin}` : ''}
                  </p>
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
                    <div style={{ marginTop: 6 }}>
                      {focusedNode.operationalLoops.map((loop) => (
                        <button
                          key={loop.targetId}
                          className="datamap-loop-badge"
                          onClick={() => setFocusedId(loop.targetId)}
                        >
                          ↺ Operational scheduler loop → {loop.targetTitle} (across crawl runs)
                        </button>
                      ))}
                    </div>
                  )}
                </div>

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

                <div className="datamap-inspector-actions">
                  <button
                    className="button primary"
                    onClick={() => onOpenDataset(focusedNode.id, 'Overview')}
                  >
                    Open dataset →
                  </button>
                  {focusedNode.accessState === 'available' && (
                    <button
                      className="button secondary"
                      onClick={() => onOpenDataset(focusedNode.id, 'Data')}
                    >
                      View connected records
                    </button>
                  )}
                </div>

                {focusedNode.concepts.length > 0 && (
                  <div className="datamap-inspector-section">
                    <h3>Shared concepts ({focusedNode.concepts.length})</h3>
                    <div className="datamap-key-list">
                      {focusedNode.concepts.map((urn) => {
                        const short = urn.split(':').pop() || urn;
                        return (
                          <button
                            key={urn}
                            className="datamap-chip"
                            aria-pressed={selectedConcept === urn}
                            onClick={() => setSelectedConcept(selectedConcept === urn ? '' : urn)}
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
                      <span>↔ Cross-catalog peer bridges</span>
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
                    <span>← Upstream sources</span>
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
                            onFocus={() => setFocusedId(peer.id)}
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
                    <span>→ Downstream dependents</span>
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
                            onFocus={() => setFocusedId(peer.id)}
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

              {/* Pane 2: Multi-Row Data Sample Table & Complete Column Schema */}
              <div className="datamap-inspector-col datamap-sample-pane">
                <div className="datamap-sample-header">
                  <div>
                    <h3>Data sample & column schema ({focusedNode.fieldCount} columns)</h3>
                    <p className="datamap-hop-meaning">
                      {isLiveSample
                        ? `Showing ${inspectorSampleRows.length}${focusedLiveCache?.total ? ` of ${focusedLiveCache.total}` : ''} live connected Parquet rows.`
                        : focusedLiveCache?.loading
                          ? 'Reading live sample rows from connected representation…'
                          : 'Illustrative sample rows from declared ODCS column examples (definition catalog).'}
                    </p>
                  </div>
                  <span className={`datamap-sample-badge ${isLiveSample ? 'live' : 'schema'}`}>
                    {isLiveSample ? '● Connected Parquet sample' : '◇ Schema sample (ODCS)'}
                  </span>
                </div>

                {/* Horizontal Sample Data Grid */}
                {inspectorSampleRows.length > 0 && focusedNode.columns.length > 0 && (
                  <div className="datamap-sample-table-wrap">
                    <table className="datamap-sample-table">
                      <thead>
                        <tr>
                          {focusedNode.columns.slice(0, 10).map((col) => (
                            <th key={col.name}>
                              <span>
                                {col.isPrimaryKey ? '🔑 ' : ''}
                                {col.name}
                              </span>
                              <small>{col.typeLabel}</small>
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {inspectorSampleRows.map((row, idx) => (
                          <tr key={idx}>
                            {focusedNode.columns.slice(0, 10).map((col) => (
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

                {/* Complete Column Dictionary */}
                <div className="datamap-schema-list-wrap">
                  <table className="datamap-schema-table">
                    <thead>
                      <tr>
                        <th>Column</th>
                        <th>Type</th>
                        <th>Role</th>
                        <th>Sample values</th>
                        <th>Description</th>
                      </tr>
                    </thead>
                    <tbody>
                      {focusedNode.columns.map((col) => {
                        const liveVals = focusedLiveCache?.rows
                          ?.map((r) => r[col.name])
                          .filter(Boolean)
                          .slice(0, 2);
                        const samples =
                          liveVals && liveVals.length > 0 ? liveVals : col.formattedExamples.slice(0, 2);
                        return (
                          <tr key={col.name}>
                            <td>
                              <code>
                                <strong>{col.name}</strong>
                              </code>
                            </td>
                            <td>
                              <span className="datamap-key-pill">{col.fullType}</span>
                            </td>
                            <td>
                              {col.isPrimaryKey
                                ? '🔑 PK'
                                : col.required
                                  ? 'Required'
                                  : 'Nullable'}
                            </td>
                            <td>
                              {samples.length > 0 ? (
                                <code>{samples.join(' · ')}</code>
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                            <td className="muted">{col.description || '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : (
            <p className="muted">Select any table on the map to inspect its columns, sample rows, and joins.</p>
          )}
        </aside>
      </div>

      {/* Searchable Relationship & Derivation Ledger */}
      <div className="datamap-ledger">
        <div className="datamap-ledger-header">
          <div>
            <h2>Declared relationships & SQL derivations</h2>
            <p className="datamap-hop-meaning">
              Showing {Math.min(ledgerLimit, filteredLedgerEdges.length)} of{' '}
              {filteredLedgerEdges.length} connections. Click any table to highlight its full path on
              the map above.
            </p>
          </div>
          <div className="datamap-edge-toggles" role="group" aria-label="Filter relationship transitions">
            {[
              { id: 'all', label: 'All transitions' },
              { id: 'cross', label: 'Cross-layer only' },
              { id: 'original->source', label: 'L0 → L1' },
              { id: 'source->extracted', label: 'L1 → L2' },
              { id: 'extracted->linked', label: 'L2 → L3' },
              { id: 'source->linked', label: 'L1 → L3' },
              { id: 'linked->answers', label: 'L3 → L4' },
              { id: 'intra', label: 'Within same layer' },
            ].map((opt) => (
              <button
                key={opt.id}
                className="datamap-chip"
                aria-pressed={ledgerTransition === opt.id}
                onClick={() => {
                  setLedgerTransition(opt.id);
                  setLedgerLimit(50);
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="datamap-ledger-table-wrap">
          <table className="datamap-ledger-table">
            <thead>
              <tr>
                <th>Flow</th>
                <th>Upstream source / hub</th>
                <th>Downstream dependent</th>
                <th>Join keys / binding</th>
                <th>Kind</th>
                <th>Meaning</th>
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
                      <LayerPill layer={edge.fromLayer} compact /> →{' '}
                      <LayerPill layer={edge.toLayer} compact />
                    </td>
                    <td>
                      <button
                        className="datamap-ledger-link"
                        onClick={() => setFocusedId(up.id)}
                      >
                        {up.title}
                      </button>
                    </td>
                    <td>
                      <button
                        className="datamap-ledger-link"
                        onClick={() => setFocusedId(down.id)}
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
              className="button secondary"
              onClick={() => setLedgerLimit((n) => n + 50)}
            >
              Show {Math.min(50, filteredLedgerEdges.length - ledgerLimit)} more connections
            </button>
          </div>
        )}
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
        <button onClick={onFocus}>{peer.title}</button>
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
