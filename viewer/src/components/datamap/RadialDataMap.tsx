import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  LAYER_META,
  LAYER_ORDER,
  type DataMapEdge,
  type DataMapEdgeKind,
  type DataMapGraph,
  type DataMapNode,
  type LineageNeighborhood,
} from '../../lib/layers';

export interface RadialDataMapProps {
  graph: DataMapGraph;
  focusedNode: DataMapNode;
  lineage?: LineageNeighborhood;
  allowedKinds: ReadonlySet<DataMapEdgeKind>;
  show2Hop: boolean;
  extraNodes?: readonly DataMapNode[];
  hoveredEdgeId: string | null;
  onHoverEdge: (edge: DataMapEdge | null) => void;
  onSelectNode: (nodeId: string) => void;
  onShowFullMap: () => void;
}

type NodePlacement = {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  ring: 0 | 1 | 2;
  subRing: 0 | 1;
  angle: number;
  side: 'center' | 'up' | 'down' | 'ring2';
};

type RadialCurve = {
  edge: DataMapEdge;
  d: string;
  tier: 'direct-up' | 'direct-down' | 'secondary' | 'muted';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  arrowAngle: number;
  arrowSize: number;
};

type StageGeom = {
  width: number;
  height: number;
  cx: number;
  cy: number;
  rx1: number;
  ry1: number;
  rx2: number;
  ry2: number;
  hasRing2: boolean;
  hasOuterDirect: boolean;
};

const MAX_RING2_NODES = 10;
const DENSE_RING1_THRESHOLD = 14;
const MEGA_HUB_THRESHOLD = 18;

function rectBorderPoint(
  cx: number,
  cy: number,
  w: number,
  h: number,
  tx: number,
  ty: number,
): [number, number] {
  const dx = tx - cx;
  const dy = ty - cy;
  if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return [cx, cy];
  const hw = w / 2;
  const hh = h / 2;
  const scale = 1 / Math.max(Math.abs(dx) / hw, Math.abs(dy) / hh);
  return [cx + dx * scale, cy + dy * scale];
}

function arrowPoints(tipX: number, tipY: number, angleRad: number, size: number): string {
  const back = size;
  const wing = size * 0.56;
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const bx = tipX - cos * back;
  const by = tipY - sin * back;
  const p1x = bx - sin * wing;
  const p1y = by + cos * wing;
  const p2x = bx + sin * wing;
  const p2y = by - cos * wing;
  return `${tipX.toFixed(1)},${tipY.toFixed(1)} ${p1x.toFixed(1)},${p1y.toFixed(1)} ${p2x.toFixed(1)},${p2y.toFixed(1)}`;
}

function primaryKeyCue(node: DataMapNode): string {
  if (node.primaryKeys.length > 0) {
    return node.primaryKeys.slice(0, 2).join(', ');
  }
  return node.shortAlias;
}

export function RadialDataMap({
  graph,
  focusedNode,
  lineage,
  allowedKinds,
  show2Hop,
  extraNodes,
  hoveredEdgeId,
  onHoverEdge,
  onSelectNode,
  onShowFullMap,
}: RadialDataMapProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const nodeElsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [stageWidth, setStageWidth] = useState(960);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.max(680, Math.round(el.clientWidth || 960));
      setStageWidth((prev) => (Math.abs(prev - next) >= 4 ? next : prev));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Partition visible neighborhood into Center (Ring 0), Direct Inputs/Outputs (Ring 1), and 2-Hop Context (Ring 2)
  const orbitData = useMemo(() => {
    const layerIdx = (l: DataMapNode['layer']) => LAYER_ORDER.indexOf(l);
    const upIds = new Set<string>();
    const downIds = new Set<string>();

    if (lineage) {
      for (const id of lineage.directUpstreamIds) {
        if (id !== focusedNode.id && graph.nodeById.has(id)) upIds.add(id);
      }
      for (const id of lineage.directDownstreamIds) {
        if (id !== focusedNode.id && !upIds.has(id) && graph.nodeById.has(id)) downIds.add(id);
      }
    }

    const upNodes = [...upIds]
      .map((id) => graph.nodeById.get(id)!)
      .sort((a, b) => layerIdx(a.layer) - layerIdx(b.layer) || a.title.localeCompare(b.title));
    const downNodes = [...downIds]
      .map((id) => graph.nodeById.get(id)!)
      .sort((a, b) => layerIdx(a.layer) - layerIdx(b.layer) || a.title.localeCompare(b.title));

    const ring1Total = upNodes.length + downNodes.length;
    const isDense = ring1Total >= DENSE_RING1_THRESHOLD;
    const isMegaHub = ring1Total >= MEGA_HUB_THRESHOLD;

    // Collect 2-hop nodes (capped cleanly so mega-hubs stay breathable)
    let ring2Nodes: DataMapNode[] = [];
    let hidden2HopCount = 0;
    if (show2Hop && !isMegaHub && lineage) {
      const candidates = [...lineage.secondHopIds]
        .filter((id) => id !== focusedNode.id && !upIds.has(id) && !downIds.has(id))
        .map((id) => graph.nodeById.get(id))
        .filter((n): n is DataMapNode => Boolean(n));

      // Prefer 2-hop tables with the most links to our Ring-1 neighborhood
      const ring1Set = new Set([...upIds, ...downIds]);
      const score = new Map<string, number>();
      for (const e of graph.edges) {
        if (!allowedKinds.has(e.kind)) continue;
        if (ring1Set.has(e.upstreamId) && lineage.secondHopIds.has(e.downstreamId)) {
          score.set(e.downstreamId, (score.get(e.downstreamId) ?? 0) + 1);
        }
        if (ring1Set.has(e.downstreamId) && lineage.secondHopIds.has(e.upstreamId)) {
          score.set(e.upstreamId, (score.get(e.upstreamId) ?? 0) + 1);
        }
      }
      candidates.sort(
        (a, b) =>
          (score.get(b.id) ?? 0) - (score.get(a.id) ?? 0) ||
          layerIdx(a.layer) - layerIdx(b.layer) ||
          a.title.localeCompare(b.title),
      );
      ring2Nodes = candidates.slice(0, MAX_RING2_NODES);
      hidden2HopCount = Math.max(0, candidates.length - ring2Nodes.length);
    } else if (lineage) {
      hidden2HopCount = lineage.secondHopIds.size;
    }

    // Small catalogs in Full map mode (e.g., 2-node watershed) may include disconnected siblings
    const seen = new Set<string>([
      focusedNode.id,
      ...upNodes.map((n) => n.id),
      ...downNodes.map((n) => n.id),
      ...ring2Nodes.map((n) => n.id),
    ]);
    const extras = (extraNodes ?? []).filter((n) => !seen.has(n.id));
    if (extras.length > 0 && ring1Total + ring2Nodes.length + extras.length <= 24) {
      ring2Nodes = [...ring2Nodes, ...extras];
    }

    const allNodes: { node: DataMapNode; ring: 0 | 1 | 2; side: NodePlacement['side'] }[] = [
      { node: focusedNode, ring: 0, side: 'center' },
      ...upNodes.map((node) => ({ node, ring: 1 as const, side: 'up' as const })),
      ...downNodes.map((node) => ({ node, ring: 1 as const, side: 'down' as const })),
      ...ring2Nodes.map((node) => ({ node, ring: 2 as const, side: 'ring2' as const })),
    ];

    return {
      upNodes,
      downNodes,
      ring2Nodes,
      allNodes,
      ring1Total,
      isDense,
      isMegaHub,
      hidden2HopCount,
    };
  }, [allowedKinds, extraNodes, focusedNode, graph, lineage, show2Hop]);

  // Initial deterministic orbital geometry before DOM measurement + collision relaxation
  const initialLayout = useMemo(() => {
    const { upNodes, downNodes, ring2Nodes, ring1Total, isDense } = orbitData;
    const hasRing2 = ring2Nodes.length > 0;
    const upStagger = upNodes.length > 10;
    const downStagger = downNodes.length > 10;
    const hasOuterDirect = upStagger || downStagger;

    const effectiveSideCount = Math.max(
      upStagger ? Math.ceil(upNodes.length / 2) : upNodes.length,
      downStagger ? Math.ceil(downNodes.length / 2) : downNodes.length,
      1,
    );
    const height = Math.max(
      480,
      Math.min(
        hasOuterDirect ? 700 : 620,
        290 +
          effectiveSideCount * (isDense ? 42 : 46) +
          (hasRing2 && ring2Nodes.length >= 3 ? 42 : 0) +
          (hasOuterDirect ? 40 : 0),
      ),
    );

    const cx = stageWidth / 2;
    const cy = height / 2 + 10;

    const busyOuter = hasOuterDirect || (hasRing2 && ring2Nodes.length >= 3);
    const rx1 = Math.min(stageWidth * (busyOuter ? 0.275 : 0.31), busyOuter ? 276 : 310);
    const ry1 = Math.min(height * (busyOuter ? 0.305 : 0.365), busyOuter ? 196 : 234);
    const rx2 = Math.min(stageWidth * 0.42, 430);
    const ry2 = Math.min(height * 0.435, height / 2 - 34);

    const centerW = 204;
    const centerH = 84;
    const r1W = isDense ? 162 : 178;
    const r1H = isDense ? 42 : 60;
    const r2W = 176;
    const r2H = 36;

    const pos = new Map<string, NodePlacement>();
    pos.set(focusedNode.id, {
      id: focusedNode.id,
      x: cx,
      y: cy,
      w: centerW,
      h: centerH,
      ring: 0,
      subRing: 0,
      angle: 0,
      side: 'center',
    });

    function placeArc(
      nodes: DataMapNode[],
      startDeg: number,
      endDeg: number,
      stagger: boolean,
      side: 'up' | 'down',
    ) {
      const count = nodes.length;
      if (count === 0) return;
      for (let i = 0; i < count; i++) {
        const deg =
          count === 1 ? (startDeg + endDeg) / 2 : startDeg + (endDeg - startDeg) * (i / (count - 1));
        const rad = (deg * Math.PI) / 180;
        const subRing: 0 | 1 = stagger && i % 2 === 1 ? 1 : 0;
        const rx = subRing === 1 ? rx2 : rx1;
        const ry = subRing === 1 ? ry2 : ry1;
        pos.set(nodes[i].id, {
          id: nodes[i].id,
          x: cx + Math.cos(rad) * rx,
          y: cy + Math.sin(rad) * ry,
          w: r1W,
          h: r1H,
          ring: 1,
          subRing,
          angle: rad,
          side,
        });
      }
    }

    if (upNodes.length > 0 && downNodes.length > 0) {
      const gapDeg = 32;
      const usable = 360 - gapDeg * 2;
      const rawUpShare = (upNodes.length / Math.max(1, ring1Total)) * usable;
      const upArc = upNodes.length === 1 ? 0 : Math.max(68, Math.min(205, rawUpShare));
      const downArc =
        downNodes.length === 1 ? 0 : Math.max(68, Math.min(256, usable - Math.max(upArc, 40)));

      placeArc(upNodes, 180 + upArc / 2, 180 - upArc / 2, upStagger, 'up');
      placeArc(downNodes, -downArc / 2, downArc / 2, downStagger, 'down');
    } else if (upNodes.length > 0) {
      placeArc(upNodes, 180 + 135, 180 - 135, upStagger, 'up');
    } else if (downNodes.length > 0) {
      placeArc(downNodes, -135, 135, downStagger, 'down');
    }

    if (hasRing2) {
      const entries = ring2Nodes.map((n, fallbackIdx) => {
        const neighborAngles: number[] = [];
        for (const e of graph.edges) {
          if (!allowedKinds.has(e.kind)) continue;
          if (e.upstreamId === n.id && pos.has(e.downstreamId) && pos.get(e.downstreamId)!.ring === 1) {
            neighborAngles.push(pos.get(e.downstreamId)!.angle);
          }
          if (e.downstreamId === n.id && pos.has(e.upstreamId) && pos.get(e.upstreamId)!.ring === 1) {
            neighborAngles.push(pos.get(e.upstreamId)!.angle);
          }
        }
        let angle: number;
        if (neighborAngles.length > 0) {
          const sx = neighborAngles.reduce((acc, a) => acc + Math.cos(a), 0);
          const sy = neighborAngles.reduce((acc, a) => acc + Math.sin(a), 0);
          angle = Math.atan2(sy, sx);
        } else {
          angle = ((fallbackIdx / Math.max(1, ring2Nodes.length)) * 360 - 60) * (Math.PI / 180);
        }
        return { n, angle };
      });

      entries.sort((a, b) => a.angle - b.angle);
      for (let i = 1; i < entries.length; i++) {
        if (entries[i].angle - entries[i - 1].angle < 0.28) {
          entries[i].angle = entries[i - 1].angle + 0.28;
        }
      }

      for (const item of entries) {
        pos.set(item.n.id, {
          id: item.n.id,
          x: cx + Math.cos(item.angle) * rx2,
          y: cy + Math.sin(item.angle) * ry2,
          w: r2W,
          h: r2H,
          ring: 2,
          subRing: 0,
          angle: item.angle,
          side: 'ring2',
        });
      }
    }

    const geom: StageGeom = {
      width: stageWidth,
      height,
      cx,
      cy,
      rx1,
      ry1,
      rx2,
      ry2,
      hasRing2,
      hasOuterDirect,
    };
    return { pos, geom };
  }, [allowedKinds, focusedNode.id, graph.edges, orbitData, stageWidth]);

  const [positions, setPositions] = useState<Map<string, NodePlacement>>(() => initialLayout.pos);
  const [curves, setCurves] = useState<RadialCurve[]>([]);

  // Synchronize exact DOM card sizes, relax overlaps deterministically, and compute border-anchored SVG curves
  useLayoutEffect(() => {
    const { geom } = initialLayout;
    const nextPos = new Map<string, NodePlacement>();
    for (const [id, p] of initialLayout.pos.entries()) {
      const el = nodeElsRef.current.get(id);
      nextPos.set(id, {
        ...p,
        w: el?.offsetWidth || p.w,
        h: el?.offsetHeight || p.h,
      });
    }

    const ids = [...nextPos.keys()];
    const padX = orbitData.isDense ? 10 : 14;
    const padY = orbitData.isDense ? 8 : 11;
    for (let iter = 0; iter < 90; iter++) {
      let moved = false;
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const a = nextPos.get(ids[i])!;
          const b = nextPos.get(ids[j])!;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const minX = (a.w + b.w) / 2 + padX;
          const minY = (a.h + b.h) / 2 + padY;
          const ox = minX - Math.abs(dx);
          const oy = minY - Math.abs(dy);
          if (ox > 0 && oy > 0) {
            moved = true;
            const aFixed = a.ring === 0;
            const bFixed = b.ring === 0;
            const pushVert = oy <= ox * 1.12;
            const signX = dx >= 0 ? 1 : -1;
            const signY = dy >= 0 ? 1 : -1;
            const totalX = pushVert ? 0 : signX * ox;
            const totalY = pushVert ? signY * oy : 0;
            if (aFixed) {
              b.x += totalX * 1.05;
              b.y += totalY * 1.05;
            } else if (bFixed) {
              a.x -= totalX * 1.05;
              a.y -= totalY * 1.05;
            } else if (a.ring < b.ring) {
              // Inner ring holds ground while outer 2-hop ring yields cleanly
              a.x -= totalX * 0.22;
              a.y -= totalY * 0.22;
              b.x += totalX * 0.84;
              b.y += totalY * 0.84;
            } else if (b.ring < a.ring) {
              a.x -= totalX * 0.84;
              a.y -= totalY * 0.84;
              b.x += totalX * 0.22;
              b.y += totalY * 0.22;
            } else {
              a.x -= totalX * 0.54;
              a.y -= totalY * 0.54;
              b.x += totalX * 0.54;
              b.y += totalY * 0.54;
            }
          }
        }
      }
      for (const id of ids) {
        const p = nextPos.get(id)!;
        if (p.ring === 0) continue;
        p.x = Math.max(p.w / 2 + 10, Math.min(geom.width - p.w / 2 - 10, p.x));
        p.y = Math.max(p.h / 2 + 28, Math.min(geom.height - p.h / 2 - 10, p.y));
      }
      if (!moved) break;
    }

    const nextCurves: RadialCurve[] = [];
    for (const edge of graph.edges) {
      if (!allowedKinds.has(edge.kind)) continue;
      const u = nextPos.get(edge.upstreamId);
      const d = nextPos.get(edge.downstreamId);
      if (!u || !d) continue;

      let tier: RadialCurve['tier'] = 'muted';
      if (lineage?.directEdgeIds.has(edge.id)) {
        tier = edge.downstreamId === focusedNode.id ? 'direct-up' : 'direct-down';
      } else if (lineage?.secondHopEdgeIds.has(edge.id)) {
        tier = 'secondary';
      } else if (edge.upstreamId === focusedNode.id) {
        tier = 'direct-down';
      } else if (edge.downstreamId === focusedNode.id) {
        tier = 'direct-up';
      }

      if (tier === 'muted') continue;

      const isDirect = tier === 'direct-up' || tier === 'direct-down';
      const [x1, y1] = rectBorderPoint(u.x, u.y, u.w, u.h, d.x, d.y);
      const [x2, y2] = rectBorderPoint(d.x, d.y, d.w, d.h, u.x, u.y);

      const dx = x2 - x1;
      const dy = y2 - y1;
      const dist = Math.hypot(dx, dy) || 1;
      const nx = -dy / dist;
      const ny = dx / dist;

      let curveAmt: number;
      if (isDirect) {
        const sideSign = (u.x + d.x) / 2 < geom.cx ? -1 : 1;
        curveAmt = Math.min(24, dist * 0.1) * (dy >= 0 ? sideSign : -sideSign);
      } else {
        const mx = (x1 + x2) / 2;
        const my = (y1 + y2) / 2;
        const outX = mx - geom.cx;
        const outY = my - geom.cy;
        const outDist = Math.hypot(outX, outY);
        const dot = outX * nx + outY * ny;
        const outSign = dot >= 0 ? 1 : -1;
        const extraAvoid = outDist < 110 ? 85 : 0;
        curveAmt = (Math.min(52, dist * 0.22) + extraAvoid) * outSign;
      }

      const cpx = (x1 + x2) / 2 + nx * curveAmt;
      const cpy = (y1 + y2) / 2 + ny * curveAmt;

      const tx = x2 - cpx;
      const ty = y2 - cpy;
      const tLen = Math.hypot(tx, ty) || 1;
      const arrowAngle = Math.atan2(ty, tx);
      const pad = isDirect ? 4.5 : 0;
      const ex = x2 - (tx / tLen) * pad;
      const ey = y2 - (ty / tLen) * pad;

      nextCurves.push({
        edge,
        d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cpx.toFixed(1)} ${cpy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`,
        tier,
        x1,
        y1,
        x2,
        y2,
        arrowAngle,
        arrowSize: orbitData.isDense ? 4.8 : 5.6,
      });
    }

    const rank: Record<RadialCurve['tier'], number> = {
      muted: 0,
      secondary: 1,
      'direct-up': 2,
      'direct-down': 3,
    };
    nextCurves.sort((a, b) => rank[a.tier] - rank[b.tier]);

    setPositions(nextPos);
    setCurves(nextCurves);
  }, [allowedKinds, focusedNode.id, graph.edges, initialLayout, lineage, orbitData.isDense]);

  const hoveredEdge = useMemo(
    () => (hoveredEdgeId ? curves.find((c) => c.edge.id === hoveredEdgeId)?.edge ?? null : null),
    [curves, hoveredEdgeId],
  );

  const { geom } = initialLayout;
  const isIsolated = orbitData.ring1Total === 0 && orbitData.ring2Nodes.length === 0;

  return (
    <div
      ref={stageRef}
      className="datamap-radial-stage"
      style={{ height: geom.height }}
    >
      {/* Orbital rings, hemisphere captions, and edges strictly BEHIND opaque cards */}
      <svg
        className="datamap-svg-overlay datamap-svg-base"
        viewBox={`0 0 ${geom.width} ${geom.height}`}
        aria-hidden="true"
      >
        <ellipse
          cx={geom.cx}
          cy={geom.cy}
          rx={geom.rx1}
          ry={geom.ry1}
          className="datamap-radial-orbit"
        />
        {(geom.hasRing2 || geom.hasOuterDirect) && (
          <ellipse
            cx={geom.cx}
            cy={geom.cy}
            rx={geom.rx2}
            ry={geom.ry2}
            className="datamap-radial-orbit is-outer"
          />
        )}
        <circle cx={geom.cx} cy={geom.cy} r={74} className="datamap-radial-aura" />

        {orbitData.upNodes.length > 0 && (
          <text x={14} y={18} textAnchor="start" className="datamap-radial-label is-up">
            ← DIRECT INPUTS ({orbitData.upNodes.length})
          </text>
        )}
        {orbitData.downNodes.length > 0 && (
          <text
            x={geom.width - 14}
            y={18}
            textAnchor="end"
            className="datamap-radial-label is-down"
          >
            DIRECT OUTPUTS ({orbitData.downNodes.length}) →
          </text>
        )}
        <text x={geom.cx} y={18} textAnchor="middle" className="datamap-radial-label">
          {geom.hasOuterDirect
            ? `1-HOP ORBIT (${orbitData.ring1Total} DIRECT)`
            : geom.hasRing2
              ? 'INNER RING: 1-HOP · OUTER RING: 2-HOP'
              : '1-HOP NEIGHBORHOOD'}
        </text>

        {curves.map((c) => {
          const isHovered = hoveredEdgeId === c.edge.id;
          return (
            <path
              key={c.edge.id}
              d={c.d}
              className={`datamap-edge-path kind-${c.edge.kind} tier-${c.tier} ${isHovered ? 'is-hovered' : ''}`}
            />
          );
        })}
      </svg>

      {/* Positioned opaque interactive dataset cards */}
      <div className="datamap-radial-nodes">
        {orbitData.allNodes.map(({ node, ring }) => {
          const p = positions.get(node.id) ?? initialLayout.pos.get(node.id);
          if (!p) return null;
          const meta = LAYER_META[node.layer];
          const isCenter = ring === 0;
          const isHoverEnd =
            hoveredEdge !== null &&
            (hoveredEdge.upstreamId === node.id || hoveredEdge.downstreamId === node.id);
          const showRef =
            node.accessState === 'no_versions' &&
            (node.layer === 'source' || node.layer === 'original');
          const showLlm = node.origin === 'model';
          const showLoop = node.operationalLoops.some((l) => l.kind === 'hierarchy');

          const cls = [
            'datamap-radial-node',
            `layer-${node.layer}`,
            isCenter ? 'is-center' : ring === 1 ? 'is-ring1' : 'is-ring2',
            orbitData.isDense && ring === 1 ? 'is-compact' : '',
            isHoverEnd ? 'is-hover-end' : '',
          ]
            .filter(Boolean)
            .join(' ');

          return (
            <button
              key={node.id}
              ref={(el) => {
                if (el) nodeElsRef.current.set(node.id, el);
                else nodeElsRef.current.delete(node.id);
              }}
              type="button"
              className={cls}
              aria-pressed={isCenter}
              aria-label={`${node.title}, ${meta.shortLabel}, ${node.fieldCount} columns`}
              style={{
                left: `${p.x.toFixed(1)}px`,
                top: `${p.y.toFixed(1)}px`,
                width: `${initialLayout.pos.get(node.id)?.w ?? p.w}px`,
              }}
              onClick={() => onSelectNode(node.id)}
            >
              {isCenter ? (
                <>
                  <span className="datamap-radial-meta">
                    <span className={`layer-pill layer-${node.layer}`}>
                      <span className="layer-pill-code">{meta.code}</span>
                      <span>{meta.shortLabel.replace(/^L\d\s*/, '')}</span>
                    </span>
                    <span className="datamap-radial-cols">
                      {showLoop && <span aria-hidden="true">↺ </span>}
                      {node.fieldCount}c
                    </span>
                  </span>
                  <span className="datamap-radial-title">{node.title}</span>
                  <span className="datamap-radial-cue">{primaryKeyCue(node)}</span>
                </>
              ) : ring === 1 ? (
                orbitData.isDense ? (
                  <span className="datamap-radial-compact-row">
                    <span className={`layer-pill layer-${node.layer} is-mini`}>
                      <span className="layer-pill-code">{meta.code}</span>
                    </span>
                    <span className="datamap-radial-title">{node.title}</span>
                  </span>
                ) : (
                  <>
                    <span className="datamap-radial-meta">
                      <span className="datamap-radial-badges">
                        <span className={`layer-pill layer-${node.layer} is-mini`}>
                          <span className="layer-pill-code">{meta.code}</span>
                        </span>
                        {showRef && <span className="datamap-node-tag ref">Ref</span>}
                        {showLlm && <span className="datamap-node-tag model">LLM</span>}
                      </span>
                      <span className="datamap-radial-cols">
                        {showLoop && <span aria-hidden="true">↺ </span>}
                        {node.fieldCount}c
                      </span>
                    </span>
                    <span className="datamap-radial-title">{node.title}</span>
                    <span className="datamap-radial-cue">{primaryKeyCue(node)}</span>
                  </>
                )
              ) : (
                <span className="datamap-radial-compact-row">
                  <span className={`layer-pill layer-${node.layer} is-mini`}>
                    <span className="layer-pill-code">{meta.code}</span>
                  </span>
                  <span className="datamap-radial-title">{node.title}</span>
                </span>
              )}
            </button>
          );
        })}

        {isIsolated && (
          <div
            className="datamap-radial-isolated"
            style={{ top: `${geom.cy + 88}px`, left: `${geom.cx}px` }}
          >
            <span>No declared joins or SQL derivations touch this table yet.</span>
            <button type="button" className="datamap-scope-banner-btn" onClick={onShowFullMap}>
              Browse all tables in Layer lanes
            </button>
          </div>
        )}
      </div>

      {/* Port dots, directional arrowheads, and hover hit-targets sit cleanly at card borders */}
      <svg
        className="datamap-svg-overlay datamap-svg-ports"
        viewBox={`0 0 ${geom.width} ${geom.height}`}
        aria-hidden="true"
      >
        {curves.map((c) => {
          const isHovered = hoveredEdgeId === c.edge.id;
          const isDirect = c.tier === 'direct-up' || c.tier === 'direct-down';
          const portClass = isHovered
            ? 'is-hovered'
            : c.tier === 'direct-up'
              ? 'is-up'
              : 'is-down';
          return (
            <g key={c.edge.id}>
              {(isDirect || isHovered) && (
                <>
                  <circle
                    cx={c.x1}
                    cy={c.y1}
                    r={isHovered ? 3.2 : 2.3}
                    className={`datamap-port-fill ${portClass}`}
                  />
                  <polygon
                    points={arrowPoints(
                      c.x2,
                      c.y2,
                      c.arrowAngle,
                      isHovered ? 6.6 : c.arrowSize,
                    )}
                    className={`datamap-port-fill ${portClass}`}
                  />
                </>
              )}
              <path
                d={c.d}
                className="datamap-edge-hit"
                onMouseEnter={() => onHoverEdge(c.edge)}
                onMouseLeave={() => onHoverEdge(null)}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}
