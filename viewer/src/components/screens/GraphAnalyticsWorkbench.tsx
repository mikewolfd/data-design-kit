/** Tabbed graph analytics workbench exposing RPQ, FSMA0001 macro, hodge-cut, SPARQL, 4-cycle, audit, and witness-pack. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveProvenanceBadge, shouldShowProvenanceBadge } from '../../lib/browser/candor-badges';
import type {
  ClientGraphNodeRefInput,
  GraphAuditResponse,
  GraphFourCycleResponse,
  GraphHodgeCutResponse,
  GraphMacroResponse,
  GraphRpqResponse,
  GraphSparqlResponse,
  GraphWitnessPackResponse,
  MacroSortBy,
  RpqTier,
} from '../../lib/browser/wire-contracts';
import { request, RequestError } from '../../lib/client';
import { CoverageCandorBanner } from './CoverageCandorBanner';
import { ProvenanceBadge, SuppressedCountPill } from './ProvenanceBadge';

export type WorkbenchTab =
  'rpq' | 'macro' | 'hodge-cut' | 'sparql' | 'four-cycle' | 'audit' | 'witness-pack';

export type GraphAnalyticsWorkbenchProps = {
  catalogId: string;
  catalogs?: ReadonlyArray<{ id: string; title: string }>;
  catalogSha256?: string;
  seedNodeRefs?: readonly ClientGraphNodeRefInput[];
  initialTab?: WorkbenchTab;
  citizenMode?: boolean;
  initialResult?: unknown;
  initialStatus?: 'idle' | 'loading' | 'ready' | 'unsupported' | 'refused' | 'failed';
  initialError?: string;
};

const TABS: ReadonlyArray<{ id: WorkbenchTab; label: string }> = [
  { id: 'rpq', label: 'RPQ paths' },
  { id: 'macro', label: 'Macro atlas' },
  { id: 'hodge-cut', label: 'Hodge cut' },
  { id: 'sparql', label: 'SPARQL pattern' },
  { id: 'four-cycle', label: '4-cycles' },
  { id: 'audit', label: 'Audit' },
  { id: 'witness-pack', label: 'Witness pack' },
];

const RPQ_TEMPLATES: ReadonlyArray<{ id: string; label: string; chain: string }> = [
  { id: 'bill-rule-entity', label: 'Bill → Rule → Entity', chain: '1,2' },
  { id: 'grant-subrecipient', label: 'Grant → Subrecipient', chain: '3,4' },
  { id: 'docket-comment-org', label: 'Docket → Comment → Org', chain: '5,6' },
];

const MACRO_SORT_OPTIONS: readonly MacroSortBy[] = [
  'surprise',
  'conflict',
  'curl',
  'curl_per_edge',
  'bridge',
  'density',
  'k_core',
  'size',
  'temporal_burst',
];

const MAX_U32 = 0xffffffff;

function parseU32Token(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 && n <= MAX_U32 ? n : null;
}

function parseU32List(raw: string): number[] {
  return raw
    .split(/[\s,]+/)
    .map((part) => parseU32Token(part))
    .filter((n): n is number => n !== null);
}

function tierToProvenance(
  tier: RpqTier | null | undefined,
): 'ASSERTED' | 'DERIVED' | 'HYPOTHESIS_SIGNAL' {
  if (tier === 'asserted') return 'ASSERTED';
  if (tier === 'derived') return 'DERIVED';
  return 'HYPOTHESIS_SIGNAL';
}

export function GraphWorkbenchResultView({
  tab,
  status,
  result,
  error,
  citizenMode = false,
  showUnverifiedLeads = false,
  onToggleUnverifiedLeads,
}: {
  tab: WorkbenchTab;
  status: 'idle' | 'loading' | 'ready' | 'unsupported' | 'refused' | 'failed';
  result?: unknown;
  error?: string;
  citizenMode?: boolean;
  showUnverifiedLeads?: boolean;
  onToggleUnverifiedLeads?: (next: boolean) => void;
}) {
  if (status === 'idle') return null;
  if (status === 'loading') {
    return (
      <p className="quiet small" role="status" style={{ marginTop: 12 }}>
        Running {tab} query…
      </p>
    );
  }
  if (status === 'unsupported') {
    return (
      <p className="quiet small" role="status" style={{ marginTop: 12 }}>
        This catalog does not expose <code>{tab}</code> yet.
      </p>
    );
  }
  if (status === 'refused') {
    return (
      <p className="quiet small" role="status" style={{ marginTop: 12 }}>
        This graph query is not permitted under the active disclosure policy.
      </p>
    );
  }
  if (status === 'failed') {
    return (
      <p role="alert" className="quiet small" style={{ marginTop: 12 }}>
        {error || `The ${tab} query did not finish.`}
      </p>
    );
  }

  if (tab === 'rpq' && result) {
    const r = result as GraphRpqResponse;
    const witnessIsHypothesis =
      r.highestTier === 'hypothesis' ||
      r.witness?.witnessTier === 'hypothesis' ||
      Boolean(r.witness?.edgeTiers?.some((t) => t === 'hypothesis'));
    const hideRpqInCitizen =
      witnessIsHypothesis &&
      !shouldShowProvenanceBadge(resolveProvenanceBadge('HYPOTHESIS_SIGNAL', { citizenMode }), {
        citizenMode,
        showUnverifiedLeads,
      });
    return (
      <div style={{ marginTop: 12 }} data-result-tab="rpq">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <b>Status: {r.status}</b>
          {r.highestTier && (
            <ProvenanceBadge
              provenance={tierToProvenance(r.highestTier)}
              citizenMode={citizenMode}
              showUnverifiedLeads={hideRpqInCitizen ? true : showUnverifiedLeads}
            />
          )}
          <SuppressedCountPill kind="REVOKED" count={r.revokedMasked} />
        </div>
        <p className="quiet small" style={{ marginTop: 4 }}>
          Visited {r.visitedStates} states · {r.edgesScanned} edges scanned · {r.wavesExpanded}{' '}
          waves
          {r.truncated ? ' (truncated)' : ''}
        </p>
        {hideRpqInCitizen ? (
          <div className="note" role="note" style={{ marginTop: 8 }}>
            Unverified hypothesis witness paths are hidden in default citizen mode.{' '}
            {onToggleUnverifiedLeads && (
              <button
                type="button"
                className="link strong"
                onClick={() => onToggleUnverifiedLeads(true)}
              >
                Show unverified leads
              </button>
            )}
          </div>
        ) : r.witness ? (
          <div style={{ marginTop: 8 }}>
            <p className="small">
              <b>Witness ({r.witness.hopCount} hops):</b> {r.witness.nodeIds.join(' → ')}
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
              {r.witness.edgeTiers.map((tier, idx) => (
                <ProvenanceBadge
                  key={idx}
                  provenance={tierToProvenance(tier)}
                  citizenMode={citizenMode}
                  showUnverifiedLeads={showUnverifiedLeads}
                />
              ))}
            </div>
          </div>
        ) : (
          <p className="quiet small" style={{ marginTop: 6 }}>
            No witness path matched the requested pattern.
          </p>
        )}
      </div>
    );
  }

  if (tab === 'macro' && result) {
    const m = result as GraphMacroResponse;
    const hideInCitizen = citizenMode && !showUnverifiedLeads;
    return (
      <div style={{ marginTop: 12 }} data-result-tab="macro">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <ProvenanceBadge
            provenance="HYPOTHESIS_SIGNAL"
            citizenMode={citizenMode}
            showUnverifiedLeads={true}
            showCaveat={true}
          />
          <span className="quiet small">
            {m.num_supernodes} supernodes · {m.super_edges_total} super-edges ({m.atlas_source})
          </span>
        </div>
        {hideInCitizen ? (
          <div className="note" role="note" style={{ marginTop: 8 }}>
            Macro-atlas anomaly signals are hidden in default citizen mode.{' '}
            {onToggleUnverifiedLeads && (
              <button
                type="button"
                className="link strong"
                onClick={() => onToggleUnverifiedLeads(true)}
              >
                Show unverified leads
              </button>
            )}
          </div>
        ) : (
          <table className="table" style={{ marginTop: 10 }}>
            <caption className="sr">FSMA0001 macro supernodes sorted by {m.sort_by}</caption>
            <thead>
              <tr>
                <th scope="col">Community</th>
                <th scope="col">Nodes</th>
                <th scope="col">Conflict</th>
                <th scope="col">Curl</th>
                <th scope="col">Surprise</th>
                <th scope="col">Sample IDs</th>
              </tr>
            </thead>
            <tbody>
              {m.supernodes.map((node) => (
                <tr key={node.comm_id}>
                  <td>{node.comm_id}</td>
                  <td>{node.node_count.toLocaleString('en-US')}</td>
                  <td>{node.conflict_edges}</td>
                  <td>{Number(node.curl_energy).toFixed(2)}</td>
                  <td>{Number(node.surprise_score).toFixed(3)}</td>
                  <td className="quiet small">{node.sample_nodes.join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    );
  }

  if (tab === 'hodge-cut' && result) {
    const h = result as GraphHodgeCutResponse;
    return (
      <div style={{ marginTop: 12 }} data-result-tab="hodge-cut">
        <p className="small">
          Cyclic fraction: <b>{(h.cyclic_fraction * 100).toFixed(1)}%</b> · Method: {h.method_used}{' '}
          · Energy: {Number(h.total_energy).toFixed(2)}
        </p>
        {h.cuts?.length > 0 && (
          <table className="table" style={{ marginTop: 8 }}>
            <caption className="sr">Hodge cycle leverage cuts</caption>
            <thead>
              <tr>
                <th scope="col">Edge</th>
                <th scope="col">Leverage</th>
                <th scope="col">Energy drop</th>
                <th scope="col">Drop %</th>
              </tr>
            </thead>
            <tbody>
              {h.cuts.map((cut) => (
                <tr key={cut.edge_idx}>
                  <td>
                    {cut.u} → {cut.v}
                  </td>
                  <td>{Number(cut.leverage).toFixed(3)}</td>
                  <td>{Number(cut.energy_drop).toFixed(3)}</td>
                  <td>{(cut.drop_fraction * 100).toFixed(1)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    );
  }

  if (tab === 'sparql' && result) {
    const s = result as GraphSparqlResponse;
    return (
      <div style={{ marginTop: 12 }} data-result-tab="sparql">
        <p className="small">
          <b>{s.bindings.length}</b> binding{s.bindings.length === 1 ? '' : 's'}
          {s.truncated ? ' (truncated)' : ''}
        </p>
        {s.bindings.length > 0 && (
          <ul className="rules begin" style={{ marginTop: 6 }}>
            {s.bindings.slice(0, 25).map((row, idx) => (
              <li key={idx} className="small">
                <code>[{row.join(', ')}]</code>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  if (tab === 'four-cycle' && result) {
    const f = result as GraphFourCycleResponse;
    return (
      <div style={{ marginTop: 12 }} data-result-tab="four-cycle">
        <p className="small">
          <b>{f.totalCount ?? f.cycles.length}</b> 4-cycle motif
          {(f.totalCount ?? f.cycles.length) === 1 ? '' : 's'}
          {f.truncated ? ' (truncated)' : ''}
        </p>
        {f.cycles.length > 0 && (
          <ul className="rules begin" style={{ marginTop: 6 }}>
            {f.cycles.slice(0, 25).map((cycle, idx) => (
              <li key={idx} className="small">
                <code>{cycle.join(' → ')}</code>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  if (tab === 'audit' && result) {
    const a = result as GraphAuditResponse;
    return (
      <div style={{ marginTop: 12 }} data-result-tab="audit">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <ProvenanceBadge
            provenance={a.displayProvenance ?? 'DERIVED'}
            citizenMode={citizenMode}
            showUnverifiedLeads={showUnverifiedLeads}
            showCaveat={true}
          />
        </div>
        <p className="small" style={{ marginTop: 6 }}>
          Sheaf conflict cycles: <b>{a.sheafConflictCycles ?? 0}</b> · Bitemporal gluing
          obstructions: <b>{a.bitemporalGluingObstructions ?? 0}</b>
          {a.truncated ? ` (truncated: ${a.truncated_reason ?? 'size_cap'})` : ''}
        </p>
      </div>
    );
  }

  if (tab === 'witness-pack' && result) {
    const w = result as GraphWitnessPackResponse;
    const resolvedProv = resolveProvenanceBadge(
      w.displayProvenance ?? w.effective_provenance_tier,
      { citizenMode },
    );
    const hideWitnessInCitizen = !shouldShowProvenanceBadge(resolvedProv, {
      citizenMode,
      showUnverifiedLeads,
    });
    return (
      <div style={{ marginTop: 12 }} data-result-tab="witness-pack">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <ProvenanceBadge
            provenance={w.displayProvenance ?? w.effective_provenance_tier}
            citizenMode={citizenMode}
            showUnverifiedLeads={hideWitnessInCitizen ? true : showUnverifiedLeads}
            showCaveat={true}
          />
          <span className="quiet small">{w.items.length} witness item(s)</span>
        </div>
        {hideWitnessInCitizen ? (
          <div className="note" role="note" style={{ marginTop: 8 }}>
            Unverified hypothesis witness pack details are hidden in default citizen mode.{' '}
            {onToggleUnverifiedLeads && (
              <button
                type="button"
                className="link strong"
                onClick={() => onToggleUnverifiedLeads(true)}
              >
                Show unverified leads
              </button>
            )}
          </div>
        ) : w.rendered ? (
          <pre
            className="small"
            style={{
              marginTop: 8,
              padding: 10,
              overflowX: 'auto',
              border: 'var(--line-divide)',
              borderRadius: 'var(--radius, 4px)',
            }}
          >
            {w.rendered}
          </pre>
        ) : (
          <pre
            className="small"
            style={{
              marginTop: 8,
              padding: 10,
              overflowX: 'auto',
              border: 'var(--line-divide)',
              borderRadius: 'var(--radius, 4px)',
            }}
          >
            {JSON.stringify(w.items, null, 2)}
          </pre>
        )}
      </div>
    );
  }

  return null;
}

export function GraphAnalyticsWorkbench({
  catalogId: initialCatalogId,
  catalogs,
  catalogSha256,
  seedNodeRefs,
  initialTab = 'rpq',
  citizenMode = false,
  initialResult,
  initialStatus = 'idle',
  initialError = '',
}: GraphAnalyticsWorkbenchProps) {
  const [catalogId, setCatalogId] = useState(initialCatalogId);
  const [tab, setTab] = useState<WorkbenchTab>(initialTab);
  const [status, setStatus] = useState<
    'idle' | 'loading' | 'ready' | 'unsupported' | 'refused' | 'failed'
  >(initialStatus);
  const [result, setResult] = useState<unknown>(initialResult);
  const [error, setError] = useState(initialError);
  const [showUnverifiedLeads, setShowUnverifiedLeads] = useState(false);

  const [rpqStart, setRpqStart] = useState('1');
  const [rpqTarget, setRpqTarget] = useState('2');
  const [rpqChain, setRpqChain] = useState(RPQ_TEMPLATES[0]!.chain);
  const [rpqMinTier, setRpqMinTier] = useState<RpqTier>('derived');

  const [macroSortBy, setMacroSortBy] = useState<MacroSortBy>('surprise');
  const [macroTopK, setMacroTopK] = useState(20);

  const [hodgeRefsText, setHodgeRefsText] = useState(() =>
    seedNodeRefs?.length
      ? JSON.stringify(seedNodeRefs)
      : '[{"dataset":"bills","key":["hr1"]},{"dataset":"rules","key":["2025-1"]}]',
  );
  const [sparqlAnchors, setSparqlAnchors] = useState('1,,');
  const [sparqlP1, setSparqlP1] = useState('1');
  const [sparqlP2, setSparqlP2] = useState('2');

  const [cycleAnchors, setCycleAnchors] = useState('1');
  const [witnessTargets, setWitnessTargets] = useState('1,2');
  const [witnessFormat, setWitnessFormat] = useState<'json' | 'markdown' | 'csv'>('json');

  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => {
    setCatalogId(initialCatalogId);
  }, [initialCatalogId]);

  const buildPayload = useCallback((): Record<string, unknown> | string => {
    if (!catalogId) return 'Choose a catalog first.';
    if (tab === 'rpq') {
      const startNode = parseU32Token(rpqStart);
      const targetNode = parseU32Token(rpqTarget);
      const chainPredicates = parseU32List(rpqChain);
      if (startNode === null || targetNode === null) {
        return 'Enter valid u32 start and target node IDs (0..4294967295).';
      }
      if (!chainPredicates.length || chainPredicates.length > 7) {
        return 'Provide between 1 and 7 integer predicate IDs.';
      }
      return {
        catalogId,
        action: 'rpq',
        startNode,
        targetNode,
        chainPredicates,
        minTier: rpqMinTier,
      };
    }
    if (tab === 'macro') {
      return {
        catalogId,
        action: 'macro',
        mode: 'scan',
        sort_by: macroSortBy,
        top_k: Math.max(1, Math.min(256, Number(macroTopK) || 20)),
        include_global_pills: true,
      };
    }
    if (tab === 'hodge-cut') {
      try {
        const parsed = JSON.parse(hodgeRefsText) as unknown;
        if (!Array.isArray(parsed) || parsed.length < 2) {
          return 'Provide at least 2 node references as a JSON array.';
        }
        return {
          catalogId,
          action: 'hodge-cut',
          mode: 'subgraph',
          nodeRefs: parsed,
          maxHops: 2,
          method: 'auto',
          top_k: 10,
        };
      } catch {
        return 'Node references must be valid JSON.';
      }
    }
    if (tab === 'sparql') {
      const parts = sparqlAnchors.split(',').slice(0, 3);
      while (parts.length < 3) parts.push('');
      const anchors = parts.map((p) => {
        const t = p.trim();
        if (!t) return null;
        return parseU32Token(t);
      });
      if (!anchors.some((a) => a !== null)) {
        return 'Provide at least one integer anchor node ID for SPARQL.';
      }
      const parsedP1 = sparqlP1.trim() ? parseU32Token(sparqlP1) : null;
      const parsedP2 = sparqlP2.trim() ? parseU32Token(sparqlP2) : null;
      if ((sparqlP1.trim() && parsedP1 === null) || (sparqlP2.trim() && parsedP2 === null)) {
        return 'Predicate IDs must be blank or non-negative u32 integers.';
      }
      return {
        catalogId,
        action: 'sparql',
        anchors,
        ...(parsedP1 !== null ? { p1: parsedP1 } : {}),
        ...(parsedP2 !== null ? { p2: parsedP2 } : {}),
        topK: 20,
      };
    }
    if (tab === 'four-cycle') {
      const anchors = [...new Set(parseU32List(cycleAnchors))];
      if (!anchors.length) return 'Provide at least one integer anchor node ID.';
      if (anchors.length > 12) return 'Provide at most 12 unique anchor node IDs.';
      return {
        catalogId,
        action: 'four-cycle',
        anchors,
        predicates: [null, null, null, null],
        directions: ['undir', 'undir', 'undir', 'undir'],
        limit: 20,
      };
    }
    if (tab === 'audit') {
      return {
        catalogId,
        action: 'audit',
        audience: citizenMode ? 'citizen' : 'default',
      };
    }
    const targets = parseU32List(witnessTargets);
    if (!targets.length) return 'Provide at least one target node ID.';
    return {
      catalogId,
      action: 'witness-pack',
      targets,
      format: witnessFormat,
      audience: citizenMode ? 'citizen' : 'default',
    };
  }, [
    catalogId,
    citizenMode,
    cycleAnchors,
    hodgeRefsText,
    macroSortBy,
    macroTopK,
    rpqChain,
    rpqMinTier,
    rpqStart,
    rpqTarget,
    sparqlAnchors,
    sparqlP1,
    sparqlP2,
    tab,
    witnessFormat,
    witnessTargets,
  ]);

  const run = async () => {
    const payload = buildPayload();
    if (typeof payload === 'string') {
      setStatus('failed');
      setError(payload);
      return;
    }
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    setStatus('loading');
    setError('');
    try {
      const data = await request<unknown>(
        '/api/graph',
        abort.signal,
        payload,
        catalogSha256 ? { 'x-ddk-catalog-sha256': catalogSha256 } : undefined,
        25_000,
      );
      if (abort.signal.aborted) return;
      setResult(data);
      setStatus('ready');
    } catch (err) {
      if (abort.signal.aborted) return;
      if (err instanceof RequestError) {
        if (err.status === 501 || err.code === 'search_not_supported') {
          setStatus('unsupported');
          return;
        }
        if (err.status === 403 || err.code === 'disclosure_refused') {
          setStatus('refused');
          return;
        }
        setStatus('failed');
        setError(err.message);
        return;
      }
      setStatus('failed');
      setError(`We couldn’t run the ${tab} graph query just now.`);
    }
  };

  return (
    <section
      className="section graph-analytics-workbench"
      aria-labelledby="graph-workbench-heading"
    >
      <div className="head">
        <h2 id="graph-workbench-heading">Graph analytics workbench</h2>
        <p className="quiet">
          RPQ paths, macro atlas, Hodge cuts, motifs, audit, and witness packs
        </p>
      </div>

      <CoverageCandorBanner catalogId={catalogId} showRule23={true} />

      <div
        role="tablist"
        aria-label="Graph analytics tools"
        className="tags"
        style={{ marginTop: 12 }}
      >
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            className="tag"
            aria-selected={tab === item.id}
            onClick={() => {
              abortRef.current?.abort();
              setTab(item.id);
              setStatus('idle');
              setResult(undefined);
              setError('');
            }}
          >
            {item.label}
          </button>
        ))}
      </div>

      <form
        className="find-value"
        style={{ marginTop: 12 }}
        onSubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        {catalogs && catalogs.length > 1 && (
          <label>
            <span>Catalog</span>
            <select
              className="pick"
              value={catalogId}
              onChange={(event) => setCatalogId(event.target.value)}
            >
              {catalogs.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
            </select>
          </label>
        )}

        {tab === 'rpq' && (
          <>
            <label>
              <span>Template</span>
              <select
                className="pick"
                onChange={(event) => {
                  const found = RPQ_TEMPLATES.find((t) => t.id === event.target.value);
                  if (found) setRpqChain(found.chain);
                }}
              >
                {RPQ_TEMPLATES.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Start node ID</span>
              <input
                type="number"
                className="pick"
                value={rpqStart}
                onChange={(event) => setRpqStart(event.target.value)}
              />
            </label>
            <label>
              <span>Target node ID</span>
              <input
                type="number"
                className="pick"
                value={rpqTarget}
                onChange={(event) => setRpqTarget(event.target.value)}
              />
            </label>
            <label>
              <span>Predicate chain</span>
              <input
                type="text"
                className="pick"
                value={rpqChain}
                onChange={(event) => setRpqChain(event.target.value)}
              />
            </label>
            <label>
              <span>Min tier</span>
              <select
                className="pick"
                value={rpqMinTier}
                onChange={(event) => setRpqMinTier(event.target.value as RpqTier)}
              >
                <option value="asserted">asserted</option>
                <option value="derived">derived</option>
                <option value="hypothesis">hypothesis</option>
              </select>
            </label>
          </>
        )}

        {tab === 'macro' && (
          <>
            <label>
              <span>Sort by</span>
              <select
                className="pick"
                value={macroSortBy}
                onChange={(event) => setMacroSortBy(event.target.value as MacroSortBy)}
              >
                {MACRO_SORT_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Top K</span>
              <input
                type="number"
                className="pick"
                min={1}
                max={256}
                value={macroTopK}
                onChange={(event) => setMacroTopK(Number(event.target.value))}
              />
            </label>
          </>
        )}

        {tab === 'hodge-cut' && (
          <label style={{ flex: '1 1 24rem' }}>
            <span>Subgraph node refs (JSON)</span>
            <input
              type="text"
              className="pick"
              value={hodgeRefsText}
              onChange={(event) => setHodgeRefsText(event.target.value)}
            />
          </label>
        )}

        {tab === 'sparql' && (
          <>
            <label>
              <span>Anchors (a,b,c)</span>
              <input
                type="text"
                className="pick"
                value={sparqlAnchors}
                onChange={(event) => setSparqlAnchors(event.target.value)}
              />
            </label>
            <label>
              <span>p1</span>
              <input
                type="number"
                className="pick"
                value={sparqlP1}
                onChange={(event) => setSparqlP1(event.target.value)}
              />
            </label>
            <label>
              <span>p2</span>
              <input
                type="number"
                className="pick"
                value={sparqlP2}
                onChange={(event) => setSparqlP2(event.target.value)}
              />
            </label>
          </>
        )}

        {tab === 'four-cycle' && (
          <label>
            <span>Anchor node IDs</span>
            <input
              type="text"
              className="pick"
              value={cycleAnchors}
              onChange={(event) => setCycleAnchors(event.target.value)}
            />
          </label>
        )}

        {tab === 'witness-pack' && (
          <>
            <label>
              <span>Target node IDs</span>
              <input
                type="text"
                className="pick"
                value={witnessTargets}
                onChange={(event) => setWitnessTargets(event.target.value)}
              />
            </label>
            <label>
              <span>Format</span>
              <select
                className="pick"
                value={witnessFormat}
                onChange={(event) =>
                  setWitnessFormat(event.target.value as 'json' | 'markdown' | 'csv')
                }
              >
                <option value="json">JSON</option>
                <option value="markdown">Markdown</option>
                <option value="csv">CSV</option>
              </select>
            </label>
          </>
        )}

        <button type="submit" className="main" disabled={status === 'loading'}>
          {status === 'loading' ? 'Running…' : `Run ${tab}`}
        </button>
      </form>

      <GraphWorkbenchResultView
        tab={tab}
        status={status}
        result={result}
        error={error}
        citizenMode={citizenMode}
        showUnverifiedLeads={showUnverifiedLeads}
        onToggleUnverifiedLeads={setShowUnverifiedLeads}
      />
    </section>
  );
}
