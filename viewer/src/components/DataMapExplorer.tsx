import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CatalogSnapshot } from '../domain/types';
import {
  LAYER_META,
  LAYER_ORDER,
  buildDataMapGraph,
  computeLineageNeighborhood,
  type DataMapEdge,
  type DataMapEdgeKind,
  type DataMapNode,
  type LayerId,
} from '../lib/layers';

type SvgCurve = {
  id: string;
  d: string;
  kind: DataMapEdgeKind;
  state: 'active-upstream' | 'active-downstream' | 'active-concept' | 'dimmed' | 'normal';
};

const DEFAULT_SHELF_LIMIT = 9;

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
    // Prefer a well-connected node in L2 or L3, falling back to highest degree overall
    const ranked = [...graph.nodes].sort((a, b) => {
      const degDiff = (degreeById.get(b.id) ?? 0) - (degreeById.get(a.id) ?? 0);
      if (degDiff !== 0) return degDiff;
      return LAYER_ORDER.indexOf(b.layer) - LAYER_ORDER.indexOf(a.layer);
    });
    return ranked[0]?.id ?? '';
  }, [graph, degreeById, initialDatasetId]);

  const [focusedId, setFocusedId] = useState<string>(defaultFocusId);
  const [query, setQuery] = useState('');
  const [selectedFamily, setSelectedFamily] = useState('');
  const [selectedConcept, setSelectedConcept] = useState('');
  const [showRelationships, setShowRelationships] = useState(true);
  const [showRecipes, setShowRecipes] = useState(true);
  const [expandedShelves, setExpandedShelves] = useState<Record<string, boolean>>({});
  const [collapsedShelves, setCollapsedShelves] = useState<Record<string, boolean>>({});
  const [ledgerTransition, setLedgerTransition] = useState<string>('all');
  const [ledgerLimit, setLedgerLimit] = useState(50);

  useEffect(() => {
    if (focusedId && graph.nodeById.has(focusedId)) return;
    setFocusedId(defaultFocusId);
  }, [defaultFocusId, focusedId, graph]);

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
        node.primaryKeys.some((k) => k.toLowerCase().includes(normalizedQuery)) ||
        node.familyLabel.toLowerCase().includes(normalizedQuery)
      );
    },
    [normalizedQuery],
  );

  // Group L1 Source nodes into ODPS Product / Source Family shelves
  const sourceShelves = useMemo(() => {
    const groups = new Map<string, { id: string; label: string; nodes: DataMapNode[] }>();
    for (const node of graph.byLayer.source) {
      if (selectedFamily && node.familyId !== selectedFamily) continue;
      if (!nodeMatchesQuery(node)) continue;
      const g = groups.get(node.familyId) ?? {
        id: node.familyId,
        label: node.familyLabel,
        nodes: [],
      };
      g.nodes.push(node);
      groups.set(node.familyId, g);
    }
    for (const g of groups.values()) {
      g.nodes.sort(
        (a, b) =>
          (degreeById.get(b.id) ?? 0) - (degreeById.get(a.id) ?? 0) ||
          a.title.localeCompare(b.title),
      );
    }
    return [...groups.values()].sort(
      (a, b) => b.nodes.length - a.nodes.length || a.label.localeCompare(b.label),
    );
  }, [graph.byLayer.source, selectedFamily, nodeMatchesQuery, degreeById]);

  // Measure DOM anchors to render live directional Bezier curves across L0 -> L1 -> L2 -> L3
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
        nodeEl ?? (node?.layer === 'source' ? shelfElementsRef.current.get(node.familyId) : undefined);
      if (!targetEl) return null;
      const r = targetEl.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      return {
        x: (side === 'right' ? r.right : r.left) - cRect.left,
        y: r.top + r.height / 2 - cRect.top,
      };
    };

    const nextCurves: SvgCurve[] = [];
    for (const edge of graph.edges) {
      if (!allowedKinds.has(edge.kind)) continue;
      const sameCol = edge.fromLayer === edge.toLayer;
      const p1 = anchorFor(edge.upstreamId, 'right');
      const p2 = anchorFor(edge.downstreamId, sameCol ? 'right' : 'left');
      if (!p1 || !p2) continue;

      let d: string;
      if (sameCol) {
        const bulge = Math.min(34, Math.max(16, Math.abs(p2.y - p1.y) * 0.22));
        d = `M ${p1.x} ${p1.y} C ${p1.x + bulge} ${p1.y}, ${p2.x + bulge} ${p2.y}, ${p2.x} ${p2.y}`;
      } else {
        const dx = Math.max(28, Math.abs(p2.x - p1.x) * 0.46);
        const dir = p2.x >= p1.x ? 1 : -1;
        d = `M ${p1.x} ${p1.y} C ${p1.x + dx * dir} ${p1.y}, ${p2.x - dx * dir} ${p2.y}, ${p2.x} ${p2.y}`;
      }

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

      nextCurves.push({ id: edge.id, d, kind: edge.kind, state });
    }
    // Paint dimmed/normal curves first, active curves on top
    nextCurves.sort((a, b) => {
      const rank = (s: SvgCurve['state']) =>
        s === 'dimmed' ? 0 : s === 'normal' ? 1 : 2;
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

  function renderNodeCard(node: DataMapNode) {
    const deg = degreeById.get(node.id) ?? 0;
    const isFocused = focusedId === node.id;
    const isUpstream = lineage?.upstreamIds.has(node.id) ?? false;
    const isDownstream = lineage?.downstreamIds.has(node.id) ?? false;
    const isConceptMatch = selectedConcept ? conceptNodeIds.has(node.id) : false;
    const isDimmed = selectedConcept
      ? !isConceptMatch
      : activeLayerFilter
        ? node.layer !== activeLayerFilter && !isFocused && !isUpstream && !isDownstream
        : Boolean(lineage && !lineage.activeNodeIds.has(node.id) && graph.edges.length > 0);

    const classes = [
      'datamap-node',
      `layer-${node.layer}`,
      isFocused ? 'is-focused' : '',
      !isFocused && isUpstream ? 'is-upstream' : '',
      !isFocused && isDownstream ? 'is-downstream' : '',
      isConceptMatch ? 'is-concept-match' : '',
      isDimmed ? 'is-dimmed' : '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <button
        key={node.id}
        ref={(el) => setNodeRef(node.id, el)}
        className={classes}
        aria-pressed={isFocused}
        onClick={() => setFocusedId(node.id)}
      >
        <span className="datamap-node-title">{node.title}</span>
        <span className="datamap-node-meta">
          <span className="datamap-node-alias" title={node.alias}>
            {node.shortAlias}
          </span>
          {deg > 0 && (
            <span className="datamap-node-degree" title={`${deg} connected relationships or SQL derivations`}>
              {deg} {deg === 1 ? 'link' : 'links'}
            </span>
          )}
        </span>
      </button>
    );
  }

  return (
    <section className="datamap-page" aria-label="Data map and layer lineage">
      <div className="datamap-hero">
        <div>
          <p className="eyebrow">Architecture & lineage map</p>
          <h1>{snapshot.title}</h1>
          <p className="datamap-hero-sub">
            Explore how raw publisher files and custody receipts (<strong>L0</strong>) normalize into
            per-publisher source tables (<strong>L1</strong>), connect across sources (<strong>L2</strong>),
            and answer named analytical questions (<strong>L3</strong>). Select any table to trace its
            upstream inputs and downstream dependents.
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
              aria-label="Filter data map tables and relationships"
              placeholder="Filter tables, aliases, primary keys, or join meanings…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="datamap-edge-toggles" role="group" aria-label="Visible connection types">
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
            {(activeLayerFilter || selectedFamily || selectedConcept || query) && (
              <button
                className="datamap-chip"
                onClick={() => {
                  onSelectLayerFilter('');
                  setSelectedFamily('');
                  setSelectedConcept('');
                  setQuery('');
                }}
              >
                Reset map filters
              </button>
            )}
          </div>
        </div>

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

      {/* Main Split Workbench: 4-Column Flow Canvas + Sticky Lineage Inspector */}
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
                const layerNodes = graph.byLayer[layer].filter(nodeMatchesQuery);
                return (
                  <div key={layer} className="datamap-column" data-layer={layer}>
                    <div className="datamap-column-header">
                      <LayerPill layer={layer} />
                      <span className="datamap-family-count">{layerNodes.length}</span>
                    </div>

                    {layer === 'source' && graph.familiesInSource.length > 1 ? (
                      sourceShelves.length > 0 ? (
                        sourceShelves.map((shelf) => {
                          const isCollapsed = !!collapsedShelves[shelf.id];
                          const isExpanded = !!expandedShelves[shelf.id] || Boolean(normalizedQuery);
                          // Always keep active lineage or concept nodes visible alongside top hubs
                          const visibleNodes = isExpanded
                            ? shelf.nodes
                            : shelf.nodes.filter(
                                (n, idx) =>
                                  idx < DEFAULT_SHELF_LIMIT ||
                                  (lineage?.activeNodeIds.has(n.id) ?? false) ||
                                  (selectedConcept ? conceptNodeIds.has(n.id) : false),
                              );
                          const hiddenCount = shelf.nodes.length - visibleNodes.length;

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
                                <span className="datamap-family-count">{shelf.nodes.length}</span>
                              </button>
                              {!isCollapsed && (
                                <>
                                  {visibleNodes.map(renderNodeCard)}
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
                                    shelf.nodes.length > DEFAULT_SHELF_LIMIT && (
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
                        })
                      ) : (
                        <p className="muted">No L1 tables match this filter.</p>
                      )
                    ) : layerNodes.length > 0 ? (
                      layerNodes.map(renderNodeCard)
                    ) : (
                      <p className="muted">No {meta.code} tables in this catalog.</p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Sticky Focused Lineage & Join Inspector */}
        <aside className="datamap-inspector" aria-label="Selected dataset lineage">
          {focusedNode ? (
            <>
              <div>
                <div className="dataset-heading-eyebrow-row">
                  <LayerPill layer={focusedNode.layer} />
                  {focusedNode.familyLabel && (
                    <span className="eyebrow">{focusedNode.familyLabel}</span>
                  )}
                </div>
                <h2>{focusedNode.title}</h2>
                <p className="datamap-inspector-alias">{focusedNode.alias}</p>
              </div>

              <p className="datamap-inspector-purpose">
                {focusedNode.purpose ||
                  focusedNode.rowMeaning ||
                  'Select Overview to inspect field definitions and constraints.'}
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
                    View records
                  </button>
                )}
              </div>

              <div className="datamap-inspector-section">
                <h3>
                  <span>Schema & keys</span>
                  <span>{focusedNode.fieldCount} fields</span>
                </h3>
                {focusedNode.primaryKeys.length > 0 ? (
                  <div className="datamap-key-list">
                    {focusedNode.primaryKeys.map((pk) => (
                      <span key={pk} className="datamap-key-pill" title="Primary key column">
                        🔑 {pk}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="datamap-hop-meaning">No primary key declared on ODCS object.</p>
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

              <div className="datamap-inspector-section">
                <h3>
                  <span>← Upstream inputs</span>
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
                    Root table in this view (no upstream dependencies).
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
                    Terminal table in this view (no downstream dependents).
                  </p>
                )}
              </div>
            </>
          ) : (
            <p className="muted">Select any table on the map to inspect its lineage and joins.</p>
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
              { id: 'source->linked', label: 'L1 → L2' },
              { id: 'linked->answers', label: 'L2 → L3' },
              { id: 'source->answers', label: 'L1 → L3' },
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
                <th>Upstream dataset</th>
                <th>Downstream dataset</th>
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
                          : `${edge.sourceFields} = ${edge.targetFields}`}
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
          : `${edge.sourceFields} = ${edge.targetFields} · ${edge.cardinality}`}
      </span>
      <p className="datamap-hop-meaning">{edge.meaning}</p>
    </div>
  );
}
