import type { Dispatch, SetStateAction } from 'react';
import { LAYER_META, type DataMapConceptSummary, type LayerId } from '../../lib/layers';

export interface DataMapToolbarProps {
  query: string;
  setQuery: (q: string) => void;
  normalizedQuery: string;
  layoutMode: 'radial' | 'lanes';
  onSelectLayout: (mode: 'radial' | 'lanes') => void;
  show2Hop: boolean;
  setShow2Hop: Dispatch<SetStateAction<boolean>>;
  canToggle2Hop: boolean;
  scopeMode: 'focused' | 'full';
  setScopeMode: (mode: 'focused' | 'full') => void;
  totalNodes: number;
  filtersOpen: boolean;
  setFiltersOpen: Dispatch<SetStateAction<boolean>>;
  filtersPanelId: string;
  activeFilterCount: number;
  hasDiscoveryFilter: boolean;
  showRelationships: boolean;
  setShowRelationships: Dispatch<SetStateAction<boolean>>;
  relationshipCount: number;
  showRecipes: boolean;
  setShowRecipes: Dispatch<SetStateAction<boolean>>;
  recipeEdgeCount: number;
  resetAllFilters: () => void;
  assuranceOptions: ReadonlyArray<{ id: string; label: string; count: number }>;
  selectedAssurance: string;
  setSelectedAssurance: (id: string) => void;
  familyOptions: ReadonlyArray<{ id: string; label: string; count: number }>;
  selectedFamily: string;
  setSelectedFamily: (id: string) => void;
  sharedConcepts: readonly DataMapConceptSummary[];
  visibleConcepts: readonly DataMapConceptSummary[];
  selectedConcept: string;
  setSelectedConcept: (urn: string) => void;
  showAllConcepts: boolean;
  setShowAllConcepts: Dispatch<SetStateAction<boolean>>;
  conceptPreviewLimit: number;
  activeLayerFilter: LayerId | '';
  onSelectLayerFilter: (layer: LayerId | '') => void;
  selectedAssuranceLabel?: string;
  selectedFamilyLabel?: string;
  selectedConceptLabel?: string;
}

export function DataMapToolbar({
  query,
  setQuery,
  normalizedQuery,
  layoutMode,
  onSelectLayout,
  show2Hop,
  setShow2Hop,
  canToggle2Hop,
  scopeMode,
  setScopeMode,
  totalNodes,
  filtersOpen,
  setFiltersOpen,
  filtersPanelId,
  activeFilterCount,
  hasDiscoveryFilter,
  showRelationships,
  setShowRelationships,
  relationshipCount,
  showRecipes,
  setShowRecipes,
  recipeEdgeCount,
  resetAllFilters,
  assuranceOptions,
  selectedAssurance,
  setSelectedAssurance,
  familyOptions,
  selectedFamily,
  setSelectedFamily,
  sharedConcepts,
  visibleConcepts,
  selectedConcept,
  setSelectedConcept,
  showAllConcepts,
  setShowAllConcepts,
  conceptPreviewLimit,
  activeLayerFilter,
  onSelectLayerFilter,
  selectedAssuranceLabel,
  selectedFamilyLabel,
  selectedConceptLabel,
}: DataMapToolbarProps) {
  return (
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
          <div className="datamap-scope-switch" role="group" aria-label="Map view">
            <button
              type="button"
              aria-pressed={layoutMode === 'radial'}
              onClick={() => onSelectLayout('radial')}
            >
              Radial graph
            </button>
            <button
              type="button"
              aria-pressed={layoutMode === 'lanes'}
              onClick={() => onSelectLayout('lanes')}
            >
              Layer lanes
            </button>
          </div>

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
              Full map ({totalNodes})
            </button>
          </div>

          {canToggle2Hop && (
            <button
              type="button"
              className="datamap-chip"
              aria-pressed={show2Hop}
              title="Toggle softer 2-hop indirect lineage context around direct connections"
              onClick={() => setShow2Hop((v) => !v)}
            >
              2-hop context
            </button>
          )}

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
              All ({totalNodes})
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
            {sharedConcepts.length > conceptPreviewLimit && (
              <button
                type="button"
                className="datamap-chip"
                onClick={() => setShowAllConcepts((v) => !v)}
              >
                {showAllConcepts
                  ? 'Show fewer'
                  : `+${sharedConcepts.length - conceptPreviewLimit} more`}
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
  );
}
