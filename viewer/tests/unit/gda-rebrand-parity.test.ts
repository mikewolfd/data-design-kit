import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { CatalogSnapshot } from '../../src/domain/types';
import {
  displayCatalogLabel,
  displayCitationText,
  displayPublicDataUrl,
} from '../../src/lib/screens/brand-labels';
import { factsOf } from '../../src/lib/screens/facts';
import { sortWords } from '../../src/lib/screens/plainly';
import { sheetFile } from '../../src/lib/screens/sheet';
import { waysToUse } from '../../src/lib/screens/use';
import { parseViewerTheme } from '../../src/lib/theme';
import { shownTableRowsLine } from '../../src/components/screens/RowsFront';
import type { DatasetView } from '../../src/lib/screens/dataset-view';
import type { Front } from '../../src/lib/screens/rows';

const TEST_DISPLAY = {
  citationName: 'Atlas Portal',
  legacyLabels: {
    'alpha catalog': 'Federal Records',
    'beta catalog': 'Entity Directory',
  },
  hostRewrites: {
    'https://legacy.example': 'https://atlas.example',
    'https://old-files.example': 'https://files.atlas.example',
  },
};

test('brand-labels and theme display overrides rewrite labels, citations, and origins strictly from config', () => {
  const theme = parseViewerTheme({
    brand: { name: 'Atlas Data Catalog', mark: 'ac' },
    display: TEST_DISPLAY,
  });
  assert.deepEqual(theme.display, TEST_DISPLAY);
  assert.equal(displayCatalogLabel('Alpha Catalog', theme.display), 'Federal Records');
  assert.equal(displayCatalogLabel('Beta Catalog', theme.display), 'Entity Directory');
  assert.equal(displayCatalogLabel('Alpha Catalog', undefined), 'Alpha Catalog');

  assert.equal(
    displayPublicDataUrl('https://legacy.example/part_a.parquet', theme.display),
    'https://atlas.example/part_a.parquet',
  );
  assert.equal(
    displayPublicDataUrl('https://legacy.example.evil.test/part_a.parquet', theme.display),
    'https://legacy.example.evil.test/part_a.parquet',
  );
  assert.equal(
    displayCitationText(
      'Agency. Dataset. From Alpha Catalog. https://legacy.example/part_a.parquet',
      theme.display,
    ),
    'Agency. Dataset. From Atlas Portal. https://atlas.example/part_a.parquet',
  );
  assert.throws(
    () =>
      parseViewerTheme({
        display: { hostRewrites: { 'http://bad.example': 'https://ok.example' } },
      }),
    /bare https origins/,
  );
});

test('waysToUse emits Python, R, and SQL for multi-file and view.files-backed datasets', () => {
  const baseView = {
    place: { catalog: 'alpha', dataset: 'sample' },
    key: 'alpha/sample',
    title: 'Sample Table',
    publisher: 'Atlas Portal',
    keys: [],
    otherNames: [],
    leads: {},
    made: {},
    before: [],
    facts: {
      source: { name: 'Source', stated: true, blank: '', lines: [{ title: 'Agency' }] },
      updated: { name: 'Updated', stated: true, blank: '', lines: [{ title: '2026' }] },
      covers: { name: 'Covers', stated: true, blank: '', lines: [{ title: '2019–2023' }] },
      leavesOut: { name: 'Leaves out', stated: false, blank: '', lines: [] },
      terms: { name: 'Terms', stated: true, blank: '', lines: [{ title: 'Public domain' }] },
      note: [],
      makers: [],
      attribution: {},
    },
    columns: [{ name: 'brand_name', label: 'Brand name', type: 'string' }],
    downloads: [],
    files: {
      urls: ['https://legacy.example/part-0.parquet', 'https://legacy.example/part-1.parquet'],
      resource: 'res-1',
    },
    citationNote: 'Catalog citation',
    citation: 'Agency. Sample Table. From Atlas Portal.',
  } as unknown as DatasetView;

  const ways = waysToUse(baseView, 'https://atlas.example/dataset?catalog=alpha&dataset=sample', {
    display: TEST_DISPLAY,
  });
  assert.deepEqual(
    ways.map((w) => w.name),
    ['AI assistant', 'Python', 'R', 'SQL', 'Citation'],
  );
  const py = ways.find((w) => w.name === 'Python')!.text;
  const r = ways.find((w) => w.name === 'R')!.text;
  const sql = ways.find((w) => w.name === 'SQL')!.text;
  for (const snippet of [py, r, sql]) {
    assert.match(snippet, /https:\/\/atlas\.example\/part-0\.parquet/);
    assert.doesNotMatch(snippet, /legacy\.example/);
  }
  assert.match(r, /arrow::read_parquet/);
  assert.match(sql, /read_parquet\(\[/);
});

test('window coverage counts as stated (no Not filled in contradiction) and internal checklists fold away', () => {
  const snapshot = {
    id: 'sample-cat',
    title: 'Sample Catalog',
    catalog: {
      project: { id: 'sample-cat' },
      datasets: [],
      sources: [],
      releases: [],
      selections: [],
    },
  } as unknown as CatalogSnapshot;
  const facts = factsOf(snapshot, { id: 'd1', alias: 'sample', title: 'Sample' } as never, {
    version: {
      id: 'v1',
      coverage: [{ kind: 'window', bounds: { field: 'year', min: '2020', max: '2024' } }],
    } as never,
    metadata: [],
    live: false,
    note: [],
  });
  assert.equal(facts.covers.stated, true);
  assert.match(facts.covers.lines[0]!.title, /2020 to 2024/);

  const sorted = sortWords(
    'Covers county election offices. Redistribution clearance checklist pending review sign-off.',
    { warning: true },
  );
  assert.equal(sorted.people, 'Covers county election offices.');
  assert.match(sorted.computers, /Redistribution clearance checklist/);
});

test('sheetFile avoids dangling trailing conjunctions and RowsFront reports shown vs read rows', () => {
  assert.equal(
    sheetFile(
      'Medicare Part D Drug Spending and Utilization by Manufacturer and Brand Name Key Figures',
    ),
    'medicare-part-d-drug-spending-and-utilization-by-manufacturer-and-brand-name.csv',
  );
  assert.doesNotMatch(
    sheetFile('Medicare Part D Drug Spending and Key Figures Long Title That Would End On And And'),
    /-and\.csv$/,
  );

  const front = {
    end: 'more',
    rows: Array.from({ length: 100 }, () => ({})),
    columns: [],
    picture: { kind: 'rows' },
  } as unknown as Front;
  assert.equal(
    shownTableRowsLine(front, 5, '61,642'),
    'Showing first 5 of 61,642 rows (from 100 read, file order)',
  );
});

test('wrangler theme config supplies ecosystem return links and rules host rewrite while Screen.astro stays vendor-neutral', () => {
  const wranglerRaw = readFileSync(join(process.cwd(), 'wrangler.jsonc'), 'utf8');
  const match = wranglerRaw.match(/"DDK_VIEWER_THEME_JSON":\s*("(?:\\.|[^"\\])*")/);
  assert.ok(match?.[1], 'DDK_VIEWER_THEME_JSON must exist in wrangler.jsonc');
  const theme = parseViewerTheme(JSON.parse(JSON.parse(match[1])));

  assert.deepEqual(theme.links, [
    { label: 'GovData Atlas', href: 'https://govdataatlas.com/' },
    { label: 'Congress', href: 'https://congress.govdataatlas.com/' },
    { label: 'Rules', href: 'https://rules.govdataatlas.com/' },
  ]);
  assert.equal(
    displayPublicDataUrl('https://app.spicy-regs.dev/rules/2025-14600', theme.display),
    'https://rules.govdataatlas.com/rules/2025-14600',
  );

  const screenSource = readFileSync(join(process.cwd(), 'src/layouts/Screen.astro'), 'utf8');
  assert.match(screenSource, /theme\.links/);
  assert.doesNotMatch(screenSource, /govdataatlas\.com/i);
});
