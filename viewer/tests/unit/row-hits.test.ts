/** A row search that only partly answered must never read as a whole one. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  computeShelfRelated,
  RowHits,
  type Inside,
  type RelatedChip,
} from '../../src/components/screens/RowHits';
import { safeLink } from '../../src/lib/display';

const shelf = { id: 'a', title: 'Alpha' };
const said = (found: Inside[string]) =>
  renderToStaticMarkup(
    createElement(RowHits, {
      shelves: [shelf] as never,
      inside: { a: found },
      query: 'court opinions',
      titles: new Map([['a/cases', 'Cases']]),
      unread: [],
      onLook: () => {},
    }),
  );
const hit = { title: 'One', locator: { catalogId: 'a', dataset: 'cases' } };
const late = [{ reason: 'branch_timeout' }];

test('a search with a part that did not answer says so, with rows and without', () => {
  const some = said({ results: [hit], hasMore: false, skippedCatalogs: late });
  assert.match(some, /At least 1 row/);
  assert.match(some, /Only some of the rows of Alpha were searched/);
  const none = said({ results: [], skippedCatalogs: late });
  assert.match(none, /Only some of the rows of Alpha were searched/);
  assert.doesNotMatch(none, /none matches/);
});

test('a whole search is not called partial', () => {
  const none = said({ results: [] });
  assert.match(none, /The rows of Alpha were searched too, and none matches/);
  assert.doesNotMatch(none, /Only some|can’t be searched|Try again/);
});

for (const reason of [
  'search_not_indexed',
  'missing_search_collection',
  'no_searchable_text',
  'members:no_searchable_text',
  'members:search_not_indexed',
  'collection_limit_reached',
])
  test(`rows skipped for ${reason} are never said to have not answered`, () => {
    for (const results of [[hit], []]) {
      const page = said({ results, skippedCatalogs: [{ reason }] });
      assert.match(page, /Some rows of Alpha can’t be searched here/);
      assert.doesNotMatch(page, /did not answer|Try again|were searched too/);
      if (!results.length) assert.match(page, /None of the rows that can be searched in Alpha/);
    }
  });

test('a part that did not answer still offers another try beside one that never can', () => {
  const page = said({
    results: [],
    skippedCatalogs: [{ reason: 'members:no_searchable_text' }, { reason: 'votes:branch_timeout' }],
  });
  assert.match(page, /did not answer/);
  assert.match(page, /Try again/);
});

test('a table that was not fully searched is named, with rows and without', () => {
  const skippedCatalogs = [{ reason: 'cases:not_fully_searched' }];
  for (const results of [[hit], []]) {
    const page = said({ results, skippedCatalogs });
    assert.match(
      page,
      /stopped before it had read all it needed in Alpha.*mention this in Cases\./,
    );
    assert.doesNotMatch(page, /can’t be searched|did not answer|Try again|none matches/);
    if (results.length) assert.match(page, /At least 1 row/);
  }
});

test('a long list of tables names the first five and counts the others', () => {
  const page = (tables: number) =>
    said({
      results: [hit],
      skippedCatalogs: Array.from({ length: tables }, (_, at) => ({
        reason: `t${at}:not_fully_searched`,
      })),
    });
  assert.doesNotMatch(page(5), /other table/);
  assert.match(page(6), / and 1 other table\./);
  assert.match(page(11), / and 6 other tables\./);
  assert.equal(page(11).match(/T\d/gi)!.length, 5);
});

test('rows searched in an older copy are said to be possibly out of date, not unsearchable', () => {
  const skippedCatalogs = [{ reason: 'cases:older_index' }];
  const some = said({ results: [hit], skippedCatalogs });
  assert.match(some, /Some tables of Alpha have changed since they were prepared for search/);
  assert.doesNotMatch(some, /can’t be searched|did not answer|Try again/);
  /* An older copy without a match doesn't show that the table has none now. */
  const none = said({ results: [], skippedCatalogs });
  assert.match(none, /Some tables of Alpha have changed/);
  assert.doesNotMatch(none, /were searched too, and none/);
  const both = said({
    results: [hit],
    skippedCatalogs: [...skippedCatalogs, { reason: 'votes:no_searchable_text' }],
  });
  assert.match(both, /Some tables of Alpha have changed/);
  assert.match(both, /Some rows of Alpha can’t be searched here/);
});

test('fs-43ba: renders stage badge, agency, honest date labels, escaped 2-line excerpt, safe source_url, and related graph chips', () => {
  const html = said({
    results: [
      {
        title: 'Medicare SNF Payment Rule FY 2026',
        stage: 'Final Rule',
        agency: 'CMS',
        publication_date: '2025-08-01',
        updatedAt: '2026-01-10',
        dateKind: 'published',
        excerpt: 'Updates rates <script>alert(1)</script> for FY 2026.',
        source_url: 'https://www.federalregister.gov/d/2025-14600',
        locator: {
          catalogId: 'a',
          dataset: 'cases',
          primaryKey: { document_number: '2025-14600' },
        },
      },
      {
        title: '42 CFR Part 483',
        stage: 'CFR',
        asOfDate: '2025-10-01',
        dateKind: 'currency',
        source_url: 'javascript:alert(1)',
        locator: { catalogId: 'a', dataset: 'cases', primaryKey: { part: '483' } },
      },
      {
        title: 'Withdrawn Proposal',
        stage: 'Withdrawal',
        updatedAt: '2026-02-01',
        dateKind: 'updated',
        excerpt: 'Should be hidden when redacted.',
        snippet: { redacted: true, text: 'Secret' },
        locator: { catalogId: 'a', dataset: 'cases', primaryKey: { id: 'w1' } },
      },
    ],
    related: [
      {
        title: 'Correction Notice 2025-15000',
        relation: 'Correction notice',
        locator: {
          catalogId: 'a',
          dataset: 'notices',
          primaryKey: { document_number: '2025-15000' },
        },
        viaAnchor: {
          catalogId: 'a',
          dataset: 'cases',
          primaryKey: { document_number: '2025-14600' },
        },
      },
      {
        title: 'OIRA Meeting EO 12866',
        relation: 'Related review',
        locator: { catalogId: 'a', dataset: 'oira', primaryKey: { rin: '0938-AU68' } },
        viaAnchor: {
          catalogId: 'a',
          dataset: 'cases',
          primaryKey: { document_number: 'collapsed-row' },
        },
      },
    ],
  });

  // Stage badges & agency
  assert.match(html, /class="hit-stage" data-tone="final">FINAL</);
  assert.match(html, /class="hit-stage" data-tone="authority">CFR</);
  assert.match(html, /class="hit-stage" data-tone="warning">WITHDRAWN</);
  assert.match(html, /class="quiet small hit-agency">CMS</);

  // Honest date labeling (never mislabeling updatedAt/asOfDate as Published)
  assert.match(html, /Published 2025-08-01 · Updated 2026-01-10/);
  assert.match(html, /As of 2025-10-01/);
  assert.match(html, /Updated 2026-02-01/);
  assert.doesNotMatch(html, /Published 2026-02-01/);

  // Plain-text escaped excerpt & redacted suppression
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /Should be hidden when redacted/);

  // Safe official source_url link & javascript: blocked
  assert.match(
    html,
    /href="https:\/\/www\.federalregister\.gov\/d\/2025-14600"[^>]*>Official source \(federalregister\.gov\)</,
  );
  assert.doesNotMatch(html, /href="javascript:/);

  // Related graph chips (attached to anchor + shelf fallback for unattached)
  assert.match(html, /Correction Notice 2025-15000/);
  assert.match(html, /Correction notice/);
  assert.match(html, /Related records from Alpha/);
  assert.match(html, /OIRA Meeting EO 12866/);
});

test('fs-43ba recheck: unresolved external/synthetic chips link to dataset screen, prose dates stay intact, safeLink hardens controls/length, and shelfRelated follows expand/filter state', () => {
  // P1-2: Unresolved external chip with synthetic key_0/key_1 falls back to dataset screen; resolved peer & internal chips link to /follow.
  const html = said({
    results: [
      {
        title: 'Medicaid Rule',
        publication_date: 'January 15, 2025',
        dateKind: 'published',
        locator: {
          catalogId: 'a',
          dataset: 'cases',
          primaryKey: { document_number: '2025-14600' },
        },
      },
    ],
    related: [
      {
        title: '42 CFR Part 483',
        relation: 'Affected CFR',
        locator: {
          catalogId: 'refspec',
          dataset: 'cfr-parts',
          external: true,
          primaryKey: { key_0: '42', key_1: '483' },
        },
        viaAnchor: {
          catalogId: 'a',
          dataset: 'cases',
          primaryKey: { document_number: '2025-14600' },
        },
      },
      {
        title: 'External Without DatasetId',
        relation: 'Unresolved external',
        locator: {
          catalogId: 'refspec',
          dataset: 'cfr-parts',
          external: true,
          primaryKey: { title: '42', part: '483' },
        },
        viaAnchor: {
          catalogId: 'a',
          dataset: 'cases',
          primaryKey: { document_number: '2025-14600' },
        },
      },
      {
        title: 'Resolved Peer CFR 438',
        relation: 'Resolved peer',
        locator: {
          catalogId: 'refspec',
          dataset: 'cfr-parts',
          datasetId: 'urn:refspec:dataset:cfr-parts',
          external: true,
          primaryKey: { title: '42', part: '438' },
        },
        viaAnchor: {
          catalogId: 'a',
          dataset: 'cases',
          primaryKey: { document_number: '2025-14600' },
        },
      },
      {
        title: 'Internal Docket',
        relation: 'Docket',
        locator: {
          catalogId: 'a',
          dataset: 'dockets',
          primaryKey: { docket_id: 'CMS-2025-0001' },
        },
        viaAnchor: {
          catalogId: 'a',
          dataset: 'cases',
          primaryKey: { document_number: '2025-14600' },
        },
      },
    ],
  });
  // Synthetic key_0/key_1 and external-without-datasetId MUST link to dataset screen, never /follow.
  assert.doesNotMatch(html, /key_0/);
  assert.doesNotMatch(html, /href="\/follow[^"]*483/);
  assert.match(
    html,
    /href="\/dataset\?catalog=refspec&amp;dataset=cfr-parts"[^>]*><span>42 CFR Part 483<\/span>/,
  );
  assert.match(
    html,
    /href="\/dataset\?catalog=refspec&amp;dataset=cfr-parts"[^>]*><span>External Without DatasetId<\/span>/,
  );
  // Resolved external peer & internal chips still link to /follow.
  assert.match(html, /href="\/follow\?[^"]*438[^"]*"[^>]*><span>Resolved Peer CFR 438<\/span>/);
  assert.match(html, /href="\/follow\?[^"]*CMS-2025-0001[^"]*"[^>]*><span>Internal Docket<\/span>/);

  // P2-3: Non-ISO prose date is never sliced to "January 15".
  assert.match(html, /Published January 15, 2025/);
  assert.equal(safeLink('https://example.org/ok'), 'https://example.org/ok');
  assert.equal(safeLink('https://example.org/\x00bad'), undefined);
  assert.equal(safeLink(`https://example.org/${'a'.repeat(2048)}`), undefined);
  assert.equal(safeLink(42 as unknown as string), undefined);

  // P2-4: computeShelfRelated removes row #5 chip when expanded and tracks filtered.related without stale chips.
  const rows = Array.from({ length: 6 }, (_, i) => ({
    title: `Row ${i}`,
    locator: { catalogId: 'a', dataset: 'cases', primaryKey: { id: String(i) } },
  }));
  const row5Chip: RelatedChip = {
    title: 'Row 5 Related',
    relation: 'Notice',
    locator: { catalogId: 'a', dataset: 'notices', primaryKey: { id: 'n5' } },
    viaAnchor: { catalogId: 'a', dataset: 'cases', primaryKey: { id: '5' } },
  };
  const filteredChip: RelatedChip = {
    title: 'Filtered Related',
    relation: 'Review',
    locator: { catalogId: 'a', dataset: 'oira', primaryKey: { id: 'r1' } },
    viaAnchor: { catalogId: 'a', dataset: 'cases', primaryKey: { id: '99' } },
  };
  const group = { key: 'a/cases', catalogId: 'a', dataset: 'cases', hits: rows };
  assert.deepEqual(
    computeShelfRelated({
      groups: [group],
      baseRelated: [row5Chip],
      expanded: {},
      filteredState: {},
    }).map((c) => c.title),
    ['Row 5 Related'],
  );
  assert.deepEqual(
    computeShelfRelated({
      groups: [group],
      baseRelated: [row5Chip],
      expanded: { 'a/cases': true },
      filteredState: {},
    }),
    [],
  );
  assert.deepEqual(
    computeShelfRelated({
      groups: [group],
      baseRelated: [row5Chip],
      expanded: {},
      filteredState: { 'a/cases': { hits: [rows[0]!], related: [filteredChip] } },
    }).map((c) => c.title),
    ['Filtered Related'],
  );
});

test('RowHits separates title and Official source with whitespace and block wrapper even when excerpt/meta are absent', () => {
  const html = said({
    results: [
      {
        title: 'Medicare Part D Drug Spending Groups',
        source_url: 'https://data.cms.gov/summary-statistics-on-use-and-payments',
        locator: {
          catalogId: 'a',
          dataset: 'cases',
          primaryKey: { id: '42' },
        },
      },
    ],
  });
  const plainText = html.replace(/<[^>]+>/g, '');
  assert.doesNotMatch(plainText, /GroupsOfficial source/);
  assert.match(plainText, /Groups\s+Official source \(data\.cms\.gov\)/);
  assert.match(
    html,
    /<div class="hit-source-row"><a class="small hit-source" href="https:\/\/data\.cms\.gov\/summary-statistics-on-use-and-payments" rel="noopener noreferrer">Official source \(data\.cms\.gov\)<\/a><\/div>/,
  );
});
