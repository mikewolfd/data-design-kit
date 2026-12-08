import { useEffect, useState, type RefObject } from 'react';
import type {
  computeLineageNeighborhood,
  DataMapEdge,
  DataMapNode,
  HierarchicalNodeItem,
} from '../../lib/layers';
import { LayerPill } from './LayerPill';

export interface DataMapInspectorProps {
  focusedNode?: DataMapNode;
  focusedHierarchy?: HierarchicalNodeItem;
  onOpenDataset: (datasetId: string, tab?: 'Overview' | 'Data' | 'Connections') => void;
  inspectorTab: 'lineage' | 'schema';
  setInspectorTab: (tab: 'lineage' | 'schema') => void;
  tabLineageId: string;
  tabSchemaId: string;
  panelLineageId: string;
  panelSchemaId: string;
  tabLineageRef: RefObject<HTMLButtonElement | null>;
  tabSchemaRef: RefObject<HTMLButtonElement | null>;
  selectNode: (nodeId: string, reveal: boolean, scrollCanvasIntoView?: boolean) => void;
  selectedConcept: string;
  setSelectedConcept: (urn: string) => void;
  lineage?: ReturnType<typeof computeLineageNeighborhood>;
  nodeById: ReadonlyMap<string, DataMapNode>;
  isLiveSample: boolean;
  inspectorSampleRows: Record<string, string>[];
  focusedLiveCache?: { rows: Record<string, string>[]; total?: number; loading?: boolean };
  columnFilter: string;
  setColumnFilter: (value: string) => void;
  visibleColumns: DataMapNode['columns'];
}

export function DataMapInspector({
  focusedNode,
  focusedHierarchy,
  onOpenDataset,
  inspectorTab,
  setInspectorTab,
  tabLineageId,
  tabSchemaId,
  panelLineageId,
  panelSchemaId,
  tabLineageRef,
  tabSchemaRef,
  selectNode,
  selectedConcept,
  setSelectedConcept,
  lineage,
  nodeById,
  isLiveSample,
  inspectorSampleRows,
  focusedLiveCache,
  columnFilter,
  setColumnFilter,
  visibleColumns,
}: DataMapInspectorProps) {
  const [descExpanded, setDescExpanded] = useState(false);

  useEffect(() => {
    setDescExpanded(false);
  }, [focusedNode?.id]);

  const purposeText =
    focusedNode?.purpose ||
    focusedNode?.rowMeaning ||
    'Select Open dataset to inspect full contract metadata and checks.';
  const isLongPurpose = purposeText.length > 180;

  return (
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
            <div className="datamap-inspector-purpose-wrap">
              <p
                className={`datamap-inspector-purpose${!descExpanded && isLongPurpose ? ' is-clamped' : ''}`}
              >
                {purposeText}
              </p>
              {isLongPurpose && (
                <button
                  type="button"
                  className="datamap-purpose-toggle"
                  aria-expanded={descExpanded}
                  onClick={() => setDescExpanded((v) => !v)}
                >
                  {descExpanded ? 'Show less' : 'Show more'}
                </button>
              )}
            </div>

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
                {focusedNode.operationalLoops.map((loop, index) => (
                  <button
                    type="button"
                    key={`${loop.targetId}-${loop.detail ?? index}`}
                    className="datamap-loop-badge"
                    onClick={() => selectNode(loop.targetId, true)}
                  >
                    <span aria-hidden="true">↺ </span>
                    {loop.kind === 'hierarchy'
                      ? `Self-hierarchy · ${loop.detail ?? loop.targetTitle}`
                      : `Operational loop → ${loop.targetTitle}`}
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
                    const peer = nodeById.get(edge.upstreamId);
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
                    const peer = nodeById.get(edge.downstreamId);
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
                    : focusedNode.accessState === 'no_versions' && inspectorSampleRows.length === 0
                      ? 'Schema & provenance only — rows live at the upstream publisher rather than re-hosted in this catalog.'
                      : 'Illustrative rows from declared column examples.'}
              </p>
              <span className={`datamap-sample-badge ${isLiveSample ? 'live' : 'schema'}`}>
                <span aria-hidden="true">{isLiveSample ? '● ' : '◇ '}</span>
                {isLiveSample
                  ? 'Connected Parquet'
                  : focusedNode.accessState === 'no_versions' && inspectorSampleRows.length === 0
                    ? 'Upstream schema'
                    : 'Schema examples'}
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
                            : col.isLookupKey
                              ? (
                                <span
                                  className="datamap-key-pill"
                                  title={
                                    col.lookupMeaning
                                      ? `Lookup key (${col.lookupCardinality ?? 'one-to-many'}): ${col.lookupMeaning}`
                                      : `Lookup key (${col.lookupCardinality ?? 'one-to-many'})`
                                  }
                                >
                                  Lookup
                                </span>
                              )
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
  );
}

export function InspectorHop({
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
