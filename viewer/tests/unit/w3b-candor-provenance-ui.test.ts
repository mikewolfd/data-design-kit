/** SSR tests for coverage candor banners, Rule XXIII enclave/opt-in, tableNotices (ddk-6h6j), and 4-tier provenance badges. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CoverageCandorBanner } from '../../src/components/screens/CoverageCandorBanner';
import { GraphWorkbenchResultView } from '../../src/components/screens/GraphAnalyticsWorkbench';
import { PassageResultsView } from '../../src/components/screens/PassageSearchPanel';
import { ProvenanceBadge, SuppressedCountPill } from '../../src/components/screens/ProvenanceBadge';
import { hitsIn, RowHits } from '../../src/components/screens/RowHits';
import { buildSafePageAnchorUrl } from '../../src/lib/browser/candor-badges';

test('tableNotices (ddk-6h6j) renders as calm informational note and NEVER as a skipped-catalog error', () => {
  const html = renderToStaticMarkup(
    createElement(RowHits, {
      shelves: [{ id: 'spicygov', title: 'SpicyGov' }],
      inside: {
        spicygov: {
          results: [
            {
              title: 'Sample Federal Register Rule',
              locator: { catalogId: 'spicygov', dataset: 'federal-register' },
            },
          ],
          tableNotices: [{ catalogId: 'spicygov', reason: 'federal-register:long_rows' }],
        },
      },
      query: 'staffing',
      titles: new Map([['spicygov/federal-register', 'Federal Register']]),
      unread: [],
      onLook: () => {},
    }),
  );
  assert.match(html, /Search routing note:/);
  assert.match(html, /searched separately for long-row matching/);
  assert.doesNotMatch(html, /did not answer|can’t be searched|Try again|skipped/);
});

test('static statutory coverage candor fallbacks cover courts, OIRA, and sampled HCRIS/CMS-OIG gaps', () => {
  const courts = renderToStaticMarkup(
    createElement(CoverageCandorBanner, {
      catalogId: 'courts_legal',
      datasets: ['court-opinion-clusters'],
      showRule23: true,
    }),
  );
  assert.match(courts, /826,000 blocked opinions/);
  assert.match(courts, /34\.6M bankruptcy dockets/);
  assert.match(courts, /House Rule XXIII Official-Only Enclave/);

  const oira = renderToStaticMarkup(
    createElement(CoverageCandorBanner, {
      datasets: ['oira-meetings'],
    }),
  );
  assert.match(oira, /OIRA-exempt independent agencies/);

  const cms = renderToStaticMarkup(
    createElement(CoverageCandorBanner, {
      datasets: ['hospital-cost-reports'],
    }),
  );
  assert.match(cms, /2,325-row extract/);
  assert.match(cms, /Sub-regulatory guidance gap/);
});

test('Rule XXIII switches to explicit 52 U.S.C. § 30111(a)(4) warning on campaign_finance opt-in', () => {
  const html = renderToStaticMarkup(
    createElement(CoverageCandorBanner, {
      campaignOptIn: true,
      coverageCandor: {
        rule23Firewall: {
          mode: 'campaign_opt_in',
          statutoryNotice: '52 U.S.C. § 30111(a)(4)',
        },
      },
    }),
  );
  assert.match(html, /data-mode="campaign_opt_in"/);
  assert.match(html, /52 U\.S\.C\. § 30111\(a\)\(4\)/);
  assert.doesNotMatch(html, /Official-Only Enclave/);
});

test('4-tier ProvenanceBadge enforces citizen hiding for HYPOTHESIS_SIGNAL and zero-ID-leak suppression pills', () => {
  const asserted = renderToStaticMarkup(createElement(ProvenanceBadge, { provenance: 'ASSERTED' }));
  assert.match(asserted, /Official Record/);
  assert.match(asserted, /data-publishable="true"/);

  const derived = renderToStaticMarkup(createElement(ProvenanceBadge, { provenance: 'DERIVED' }));
  assert.match(derived, /Linked from records/);
  assert.match(derived, /data-publishable="false"/);

  // Planted negative control: HYPOTHESIS_SIGNAL hidden in default citizen mode!
  const hiddenCitizen = renderToStaticMarkup(
    createElement(ProvenanceBadge, {
      provenance: 'HYPOTHESIS_SIGNAL',
      citizenMode: true,
      showUnverifiedLeads: false,
    }),
  );
  assert.equal(hiddenCitizen, '');

  const shownCitizen = renderToStaticMarkup(
    createElement(ProvenanceBadge, {
      provenance: 'HYPOTHESIS_SIGNAL',
      citizenMode: true,
      showUnverifiedLeads: true,
    }),
  );
  assert.match(shownCitizen, /Unusual pattern — check before citing/);
  assert.match(shownCitizen, /data-publishable="false"/);

  const hitFiltered = renderToStaticMarkup(
    createElement(RowHits, {
      shelves: [{ id: 'a', title: 'Alpha' }],
      inside: {
        a: {
          results: [
            {
              title: 'Secret Unverified Lead',
              locator: { catalogId: 'a', dataset: 'cases' },
              provenance: {
                tier: 'HYPOTHESIS_SIGNAL',
                badgeLabel: 'Unverified lead',
                label: 'Hypothesis',
                showInDefaultCitizenUi: false,
                publishableAsFact: false,
                caveat: 'Do not cite',
                hypothesisBleedCount: 1,
              },
            },
          ],
        },
      },
      query: 'test',
      titles: new Map([['a/cases', 'Cases']]),
      unread: [],
      citizenMode: true,
      showUnverifiedLeads: false,
      onLook: () => {},
    }),
  );
  assert.doesNotMatch(hitFiltered, /Secret Unverified Lead/);

  const suppressed = renderToStaticMarkup(
    createElement(SuppressedCountPill, { kind: 'REVOKED', count: 12 }),
  );
  assert.match(suppressed, /12 revoked/);
  assert.doesNotMatch(suppressed, /SECRET_ID/);
});

test('planted negative controls: HYPOTHESIS_SIGNAL hidden across rpq, witness-pack, PassageResultsView, and RowHits counts', () => {
  // 1. RPQ hypothesis witness path hidden in citizen mode
  const rpqHidden = renderToStaticMarkup(
    createElement(GraphWorkbenchResultView, {
      tab: 'rpq',
      status: 'ready',
      citizenMode: true,
      showUnverifiedLeads: false,
      result: {
        catalog: 'spicygov',
        catalogSha256: 'abc',
        status: 'matched',
        highestTier: 'hypothesis',
        witness: {
          nodeIds: [9901, 9902, 9903],
          edgePreds: [1, 2],
          edgeTiers: ['asserted', 'hypothesis'],
          witnessTier: 'hypothesis',
          hopCount: 2,
          epochIntersection: null,
          truncated: false,
        },
        truncated: false,
        visitedStates: 10,
        assertedEvictions: 0,
        droppedLowTier: 0,
        revokedMasked: 0,
        edgesScanned: 5,
        wavesExpanded: 2,
        dirGets: 1,
        adjGets: 1,
      },
    }),
  );
  assert.doesNotMatch(rpqHidden, /9901 → 9902 → 9903/);
  assert.match(rpqHidden, /hidden in default citizen mode/);

  // 2. Witness-pack hypothesis content hidden in citizen mode
  const wpHidden = renderToStaticMarkup(
    createElement(GraphWorkbenchResultView, {
      tab: 'witness-pack',
      status: 'ready',
      citizenMode: true,
      showUnverifiedLeads: false,
      result: {
        catalog: 'spicygov',
        catalogSha256: 'abc',
        schema_version: 'v1',
        effective_provenance_tier: 'HYPOTHESIS_SIGNAL',
        displayProvenance: {
          tier: 'HYPOTHESIS_SIGNAL',
          badgeLabel: 'Unverified lead',
          label: 'Hypothesis',
          showInDefaultCitizenUi: false,
          publishableAsFact: false,
          caveat: 'Check before citing',
          hypothesisBleedCount: 1,
        },
        items: [{ secret: 'HYPOTHESIS_SECRET_PAYLOAD' }],
        rendered: 'HYPOTHESIS_SECRET_PAYLOAD',
      },
    }),
  );
  assert.doesNotMatch(wpHidden, /HYPOTHESIS_SECRET_PAYLOAD/);
  assert.match(wpHidden, /hidden in default citizen mode/);

  // 3. PassageResultsView hides HYPOTHESIS_SIGNAL doc in default citizen mode & preserves #page=N anchor
  const passageHidden = renderToStaticMarkup(
    createElement(PassageResultsView, {
      citizenMode: true,
      showUnverifiedLeads: false,
      state: {
        kind: 'ready',
        response: {
          catalog: 'spicygov',
          docs: [
            {
              docId: 1,
              score: 0.9,
              citations: {
                title: 'Official Rule Text',
                pageAnchorUrl: 'https://www.govinfo.gov/rule.pdf#page=7',
                snippet: 'Verified statutory text',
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
              docId: 2,
              score: 0.8,
              citations: {
                title: 'LEAKED_HYPOTHESIS_PASSAGE',
                sourceUrl: 'https://www.govinfo.gov/lead.pdf',
                pageNumber: 3,
              },
              provenance: {
                tier: 'HYPOTHESIS_SIGNAL',
                badgeLabel: 'Unverified lead',
                label: 'Hypothesis',
                showInDefaultCitizenUi: false,
                publishableAsFact: false,
                caveat: 'Do not cite',
                hypothesisBleedCount: 1,
              },
            },
          ],
          passages: [],
        },
      },
    }),
  );
  assert.match(passageHidden, /Official Rule Text/);
  assert.match(passageHidden, /https:\/\/www\.govinfo\.gov\/rule\.pdf#page=7/);
  assert.doesNotMatch(passageHidden, /LEAKED_HYPOTHESIS_PASSAGE/);
  assert.match(passageHidden, /1 unverified lead is hidden/);

  // 4. buildSafePageAnchorUrl preserves valid #page=N when pageNumber omitted
  assert.equal(
    buildSafePageAnchorUrl('https://www.govinfo.gov/doc.pdf#page=12'),
    'https://www.govinfo.gov/doc.pdf#page=12',
  );

  // 5. RowHits heading count & hitsIn reflect citizen-visible hits only
  const inside = {
    a: {
      results: [
        {
          title: 'Hidden Lead',
          locator: { catalogId: 'a', dataset: 'cases' },
          provenance: {
            tier: 'HYPOTHESIS_SIGNAL' as const,
            badgeLabel: 'Unverified lead',
            label: 'Hypothesis',
            showInDefaultCitizenUi: false,
            publishableAsFact: false,
            caveat: 'Do not cite',
            hypothesisBleedCount: 1,
          },
        },
      ],
    },
  };
  assert.equal(hitsIn(inside, { citizenMode: true, showUnverifiedLeads: false }), 0);
  const countHtml = renderToStaticMarkup(
    createElement(RowHits, {
      shelves: [{ id: 'a', title: 'Alpha' }],
      inside,
      query: 'test',
      titles: new Map([['a/cases', 'Cases']]),
      unread: [],
      citizenMode: true,
      showUnverifiedLeads: false,
      onLook: () => {},
    }),
  );
  assert.match(countHtml, /0 rows/);
  assert.doesNotMatch(countHtml, /1 row/);
});
