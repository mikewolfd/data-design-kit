/** SSR tests for Wave 3B UI Garage panels: Typeahead, Passages (#page=N), Histograms, and Graph Workbench. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  GraphAnalyticsWorkbench,
  GraphWorkbenchResultView,
} from '../../src/components/screens/GraphAnalyticsWorkbench';
import { HistogramCharts } from '../../src/components/screens/HistogramCharts';
import {
  PassageResultsView,
  PassageSearchPanel,
} from '../../src/components/screens/PassageSearchPanel';
import { FacetPanelView } from '../../src/components/screens/RowFacets';
import {
  TypeaheadDropdownView,
  TypeaheadSuggest,
} from '../../src/components/screens/TypeaheadSuggest';
import { buildSafePageAnchorUrl } from '../../src/lib/browser/candor-badges';

test('TypeaheadSuggest renders SSR-safely with suggestions, didYouMean chip, and bounded Cox regex label', () => {
  const html = renderToStaticMarkup(
    createElement(TypeaheadSuggest, {
      value: 'medic',
      regexCapable: true,
      onValueChange: () => {},
      onSubmitQuery: () => {},
      initialSuggestions: [{ term: 'medicare', df: 1200 }],
      initialOpen: true,
      initialActiveIndex: 0,
      didYouMean: {
        suggestedQuery: 'medicaid',
        replacements: [{ from: 'medic', to: 'medicaid', editDistance: 2, df: 900 }],
      },
    }),
  );
  assert.match(html, /role="combobox"/);
  assert.match(html, /role="listbox"/);
  assert.match(html, /medicare/);
  assert.match(html, /1,200/);
  assert.match(html, /Did you mean/);
  assert.match(html, /medicaid/);
  assert.match(html, /Bounded Cox regex/);

  const hidden = renderToStaticMarkup(
    createElement(TypeaheadDropdownView, {
      listboxId: 'lb',
      suggestions: [{ term: 'oira', df: 5 }],
      activeIndex: -1,
      open: false,
      onSelect: () => {},
    }),
  );
  assert.doesNotMatch(hidden, /role="listbox"/);
});

test('PassageSearchPanel builds safe #page=N anchors and planted negative control rejects javascript:/data: URLs', () => {
  assert.equal(
    buildSafePageAnchorUrl('https://www.federalregister.gov/doc.pdf#page=2', 7),
    'https://www.federalregister.gov/doc.pdf#page=7',
  );
  assert.equal(buildSafePageAnchorUrl('javascript:alert(1)', 3), undefined);
  assert.equal(buildSafePageAnchorUrl('data:text/html,<script>', 1), undefined);

  const html = renderToStaticMarkup(
    createElement(PassageResultsView, {
      state: {
        kind: 'ready',
        response: {
          catalog: 'spicygov',
          dataset: 'federal-register',
          docs: [
            {
              docId: 101,
              score: 0.92,
              dataset: 'federal-register',
              pageNumber: 7,
              pageCount: 40,
              pageAnchorUrl: 'https://www.federalregister.gov/doc.pdf#page=7',
              citations: {
                title: 'CMS Staffing Rule',
                sourceUrl: 'https://www.federalregister.gov/doc.pdf',
                pageNumber: 7,
                pageCount: 40,
                section: 'III.B',
                snippet: 'Minimum staffing hours per resident day.',
              },
              provenance: {
                tier: 'ASSERTED',
                badgeLabel: 'Official Record',
                label: 'Asserted',
                showInDefaultCitizenUi: true,
                publishableAsFact: true,
                caveat: '',
                hypothesisBleedCount: 0,
              },
            },
            {
              docId: 102,
              score: 0.5,
              pageNumber: 2,
              citations: {
                title: 'Blocked JS Scheme',
                sourceUrl: 'javascript:alert(1)',
                pageNumber: 2,
              },
            },
          ],
          passages: [],
        },
      },
    }),
  );
  assert.match(html, /href="https:\/\/www\.federalregister\.gov\/doc\.pdf#page=7"/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.match(html, /Page 7 of 40/);
  assert.match(html, /Official Record/);
  assert.doesNotMatch(html, /href="javascript:/);
  assert.doesNotMatch(html, /#page=7#page=7/);

  const panelHtml = renderToStaticMarkup(
    createElement(PassageSearchPanel, { catalogId: 'spicygov' }),
  );
  assert.match(panelHtml, /Search inside document passages/);
});

test('HistogramCharts and RowFacets render accessible date/numeric bars and k >= minCellCount suppression badge', () => {
  const html = renderToStaticMarkup(
    createElement(FacetPanelView, {
      state: {
        kind: 'ready',
        answer: {
          catalog: 'cms',
          dataset: 'hospital-cost-reports',
          facets: { state: [{ value: 'CA', count: 120 }] },
          minCellCount: 11,
          suppressedCells: 4,
          dateHistograms: {
            fiscal_year: {
              field: 'fiscal_year',
              interval: 'year',
              missingCount: 3,
              buckets: [
                { key: '2024', count: 50 },
                { key: '2025', count: 100 },
              ],
            },
          },
          numericHistograms: {
            bed_count: {
              field: 'bed_count',
              missingCount: 1,
              buckets: [
                { min: 0, max: 100, count: 80 },
                { min: 100, max: 500, count: 40 },
              ],
            },
          },
        },
      },
      filters: {},
      onOpen: () => {},
      onToggle: () => {},
      onClear: () => {},
      onRetry: () => {},
    }),
  );
  assert.match(html, /k &gt;= 11/);
  assert.match(html, /4 cells suppressed/);
  assert.match(html, /role="img"/);
  assert.match(html, /2025: 100/);
  assert.match(html, /0–100: 80/);

  const empty = renderToStaticMarkup(createElement(HistogramCharts, {}));
  assert.equal(empty, '');
});

test('GraphAnalyticsWorkbench renders all 7 tabs, RPQ witness tiers, macro HYPOTHESIS_SIGNAL guard, audit, and witness-pack', () => {
  const workbench = renderToStaticMarkup(
    createElement(GraphAnalyticsWorkbench, { catalogId: 'spicygov' }),
  );
  for (const label of [
    'RPQ paths',
    'Macro atlas',
    'Hodge cut',
    'SPARQL pattern',
    '4-cycles',
    'Audit',
    'Witness pack',
  ]) {
    assert.match(workbench, new RegExp(label));
  }
  assert.match(workbench, /House Rule XXIII Official-Only Enclave/);

  const rpqHtml = renderToStaticMarkup(
    createElement(GraphWorkbenchResultView, {
      tab: 'rpq',
      status: 'ready',
      result: {
        catalog: 'spicygov',
        catalogSha256: 'a'.repeat(64),
        status: 'matched',
        highestTier: 'derived',
        witness: {
          nodeIds: [1, 2, 3],
          edgePreds: [10, 20],
          edgeTiers: ['asserted', 'derived'],
          witnessTier: 'derived',
          hopCount: 2,
          epochIntersection: { start: 2024, end: 2026 },
          truncated: false,
        },
        truncated: false,
        visitedStates: 12,
        assertedEvictions: 0,
        droppedLowTier: 1,
        revokedMasked: 3,
        edgesScanned: 50,
        wavesExpanded: 2,
        dirGets: 1,
        adjGets: 2,
      },
    }),
  );
  assert.match(rpqHtml, /1 → 2 → 3/);
  assert.match(rpqHtml, /3 revoked/);
  assert.match(rpqHtml, /Official Record/);
  assert.match(rpqHtml, /Linked from records/);

  // Citizen default mode MUST hide macro supernode table until opt-in!
  const macroHidden = renderToStaticMarkup(
    createElement(GraphWorkbenchResultView, {
      tab: 'macro',
      status: 'ready',
      citizenMode: true,
      showUnverifiedLeads: false,
      result: {
        catalog: 'spicygov',
        catalogSha256: 'a'.repeat(64),
        provenance_tier: 'HYPOTHESIS_SIGNAL',
        atlas_source: 'fsma_macro_atlas',
        atlas_live_compatible: true,
        stpgc_beta1_invariant: true,
        nodes: 100,
        edges: 200,
        num_supernodes: 1,
        num_super_edges: 0,
        sort_by: 'surprise',
        top_k: 20,
        stpgc: {},
        supernodes: [
          {
            comm_id: 7,
            node_count: 55,
            internal_edges: 90,
            cut_edges: 5,
            ext_super_neighbors: 1,
            max_k_core: 4,
            mean_k_core: 2.5,
            conflict_edges: 3,
            conflict_density: 0.03,
            curl_energy: 1.5,
            curl_energy_per_edge: 0.01,
            curl_all_frac: 0.2,
            bridge_entropy: 0.4,
            temporal_burst: 0.8,
            surprise_score: 0.91,
            density: 0.5,
            flags: 0,
            sample_nodes: [11, 22],
          },
        ],
        super_edges: [],
        super_edges_total: 0,
        global_predicate_pills: [],
        global_churn_pills: [],
      },
    }),
  );
  assert.match(macroHidden, /Unusual pattern — check before citing/);
  assert.match(macroHidden, /hidden in default citizen mode/);
  assert.doesNotMatch(macroHidden, /<td>55<\/td>/);

  const witnessHtml = renderToStaticMarkup(
    createElement(GraphWorkbenchResultView, {
      tab: 'witness-pack',
      status: 'ready',
      result: {
        catalog: 'spicygov',
        catalogSha256: 'a'.repeat(64),
        schema_version: 'v1',
        effective_provenance_tier: 'DERIVED',
        displayProvenance: {
          tier: 'DERIVED',
          badgeLabel: 'Linked from records',
          label: 'Derived',
          showInDefaultCitizenUi: true,
          publishableAsFact: false,
          caveat: 'Verify source.',
          hypothesisBleedCount: 0,
        },
        items: [{ id: 1 }],
        rendered: 'node,tier\n1,DERIVED',
      },
    }),
  );
  assert.match(witnessHtml, /node,tier/);
  assert.match(witnessHtml, /Linked from records/);
});

test('ConnectionsScreen wraps GraphAnalyticsWorkbench inside a collapsed developer disclosure', () => {
  const source = readFileSync(
    join(process.cwd(), 'src/components/screens/ConnectionsScreen.astro'),
    'utf8',
  );
  assert.match(
    source,
    /<details class="more">\s*<summary>Advanced graph diagnostics \(for developers\)<\/summary>[\s\S]*?<GraphAnalyticsWorkbench[\s\S]*?<\/details>/,
  );
  assert.doesNotMatch(source, /<details[^>]*\bopen\b[^>]*>\s*<summary>Advanced graph diagnostics/);
});
