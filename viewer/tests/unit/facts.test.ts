/** The facts every table is judged by read the same wherever they are shown, and a blank one says so. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { CatalogSnapshot } from '../../src/domain/types';
import { datasetPrompt, datasetText } from '../../src/lib/screens/assistant';
import { compactCatalog } from '../../src/lib/screens/compact';
import { datasetView, sourcesView, type DatasetView } from '../../src/lib/screens/dataset-view';
import { factsText, lineText, listOf } from '../../src/lib/screens/facts';
import { waysToUse } from '../../src/lib/screens/use';

const site = 'https://data.example';
const raw = JSON.parse(
  readFileSync(
    new URL('../../fixtures/applications/commerce-native/catalog.ddk.json', import.meta.url),
    'utf8',
  ),
);
/** The example shop with one table changed, and nothing on record about how anything was built. */
function shop(change: (catalog: CatalogSnapshot['catalog']) => void = () => {}) {
  const catalog = structuredClone(raw) as CatalogSnapshot['catalog'];
  catalog.productions = [];
  catalog.sources = [];
  for (const version of catalog.versions) version.sources = [];
  change(catalog);
  return {
    id: 'shop',
    title: 'Corner Shop',
    mode: 'live',
    audience: 'local',
    catalog,
    capabilities: { read: true },
    identity: { catalogSha256: 'a'.repeat(64) },
  } as unknown as CatalogSnapshot;
}
function open(snapshot: CatalogSnapshot, alias = 'daily-revenue'): DatasetView {
  const dataset = snapshot.catalog.datasets.find((item) => item.alias === alias)!;
  return datasetView(snapshot, dataset, { catalog: 'shop', dataset: alias }, site);
}
/** Add only the requested scopes, each bound to the fixture's own identifiers. */
function withRecords({
  own,
  versioned,
  defaults,
  file,
}: {
  own?: object;
  versioned?: object;
  defaults?: object;
  file?: object;
}) {
  return shop((catalog) => {
    const dataset = catalog.datasets.find((item) => item.alias === 'daily-revenue')!;
    const version = catalog.versions.find(
      (item) => item.dataset === dataset.alias || item.dataset === dataset.id,
    )!;
    const { contractId, version: definition, object, source } = dataset.definition;
    const resource = catalog.representations.find((item) => item.version === version.id)!;
    const binding = { datasetId: dataset.id, versionId: version.id };
    const target = {
      kind: 'dataset',
      datasetId: dataset.id,
      definition: { contractId, version: definition, object, sourceSha256: source.sha256 },
    };
    const assembly = (catalog.extensions ??= {})['urn:ddk:catalog:assembly'] as Record<
      string,
      unknown
    >;
    assembly.projectExtensions = [
      {
        project: catalog.project,
        namespace: '',
        extensions: {
          'urn:ddk:publisher:discovery': {
            schemaVersion: 1,
            ...(defaults ? { defaults } : {}),
            records: [
              ...(own ? [{ target, ...own }] : []),
              ...(versioned ? [{ target: { kind: 'version', ...binding }, ...versioned }] : []),
              ...(file
                ? [
                    {
                      target: { kind: 'representation', ...binding, representationId: resource.id },
                      ...file,
                    },
                  ]
                : []),
            ],
          },
        },
      },
    ];
  });
}

test('every fact a publisher left blank says that it is blank', () => {
  const { facts, citation, citationNote } = open(shop());
  assert.deepEqual(
    listOf(facts).map(({ name, stated }) => [name, stated]),
    [
      ['Where it came from', false],
      ['Last updated', false],
      ['What it covers', false],
      ['What it leaves out', false],
      ['Terms of use', false],
    ],
  );
  const text = factsText(facts).join('\n');
  assert.match(text, /The catalog has no entry for the original source\./);
  assert.match(text, /The catalog has no entry for this\./);
  assert.match(text, /The catalog has no entry for dates or places\./);
  assert.match(text, /The catalog has no entry for this\. Something may still be missing\./);
  assert.match(
    text,
    /The catalog has no entry for this\. Ask Corner Shop before you republish the data\./,
  );
  assert.match(citation, /^Corner Shop\. /);
  assert.match(citationNote, /add the original source if you know it/);
});

const records = {
  own: {
    publishers: [{ name: 'Harbor Office', url: 'https://harbor.example/' }],
    dates: [{ kind: 'dataUpdated', value: '2026-01-05' }],
    updateFrequency: 'Weekly',
    coverage: { geography: 'The north quay', exclusions: 'Boats under five meters.' },
    terms: [{ label: 'Harbor open terms', scope: 'data', url: 'https://harbor.example/terms' }],
  },
  versioned: { dates: [{ kind: 'dataUpdated', value: '2026-03-09' }] },
} as const;

const defaults = {
  publishers: [{ name: 'Public Records Office' }],
  terms: [{ label: 'Public domain', scope: 'data', url: 'https://records.example/terms' }],
  support: [{ label: 'Questions', url: 'mailto:help@records.example' }],
};

test('catalog defaults reach a table with no record, leaving the other missing facts visible', () => {
  const snapshot = withRecords({ defaults });
  const view = open(snapshot, 'customers');
  assert.deepEqual(view.facts.terms.lines, [
    { title: 'Public domain', url: 'https://records.example/terms', says: 'for the data' },
  ]);
  assert.deepEqual(
    listOf(view.facts)
      .filter((fact) => !fact.stated)
      .map((fact) => fact.blank),
    ['last update', 'dates or places covered', 'what is left out'],
  );
  assert.match(view.citation, /^Public Records Office\./);
  const dataset = snapshot.catalog.datasets.find(({ alias }) => alias === 'customers')!;
  assert.deepEqual(sourcesView(snapshot, dataset, view).help, [
    { title: 'Questions', url: 'mailto:help@records.example' },
  ]);
  assert.doesNotMatch(factsText(view.facts).join('\n'), /for derived tables/);
});

test('local credits and help replace their defaults without hiding inherited terms', () => {
  const snapshot = withRecords({
    defaults,
    own: { publishers: [{ name: 'Local Office' }] },
    file: { support: [{ label: 'File help', url: 'https://help.example/' }] },
  });
  const view = open(snapshot);
  assert.deepEqual(view.facts.makers, [{ title: 'Local Office' }]);
  assert.deepEqual(view.facts.attribution.terms, defaults.terms);
  const dataset = snapshot.catalog.datasets.find(({ alias }) => alias === 'daily-revenue')!;
  assert.deepEqual(sourcesView(snapshot, dataset, view).help, [
    { title: 'File help', url: 'https://help.example/' },
  ]);
});

test('uppercase MAILTO support links stay clickable help entries', () => {
  const snapshot = withRecords({
    defaults: {
      support: [{ label: 'Questions', url: 'MAILTO:HELP@RECORDS.EXAMPLE' }],
    },
  });
  const view = open(snapshot, 'customers');
  const dataset = snapshot.catalog.datasets.find(({ alias }) => alias === 'customers')!;
  assert.deepEqual(sourcesView(snapshot, dataset, view).help, [
    { title: 'Questions', url: 'MAILTO:HELP@RECORDS.EXAMPLE' },
  ]);
});

test('the narrowest terms replace the whole list, independently of publishers and support', () => {
  const own = { terms: [{ label: 'No commercial use', scope: 'data' }] };
  const version = { terms: [{ label: 'Research only', scope: 'data' }] };
  const file = { terms: [{ label: 'No solicitation', scope: 'data' }] };
  const sample = {
    ...defaults,
    terms: [...defaults.terms, { label: 'Open text', scope: 'portalText' }],
  };
  for (const [snapshot, expected] of [
    [
      withRecords({ own, versioned: { coverage: { geography: 'North' } }, defaults: sample }),
      'No commercial use',
    ],
    [withRecords({ own, versioned: version, defaults: sample }), 'Research only'],
    [withRecords({ own, versioned: version, defaults: sample, file }), 'No solicitation'],
    [withRecords({ defaults: sample, file }), 'No solicitation'],
    [withRecords({ own, versioned: version, file }), 'No solicitation'],
  ] as const) {
    const view = open(snapshot);
    assert.deepEqual(view.facts.terms.lines, [{ title: expected, says: 'for the data' }]);
    assert.doesNotMatch(datasetPrompt(view, site).text, /Public domain|Open text/);
  }
  const snapshot = withRecords({ own, defaults });
  assert.equal(open(snapshot).facts.source.short, 'Source: Public Records Office');
  assert.equal(open(snapshot, 'customers').facts.terms.lines[0]?.title, 'Public domain');
});

test('an empty list or explicit unknown stops inheritance at the selected scope', () => {
  for (const snapshot of [
    withRecords({ own: { terms: [] }, defaults }),
    withRecords({ own: { unknowns: [{ fact: 'terms' }] }, defaults }),
    withRecords({ own: records.own, defaults, file: { unknowns: [{ fact: 'terms' }] } }),
  ]) {
    const { facts } = open(snapshot);
    assert.equal(facts.terms.stated, false);
    assert.doesNotMatch(factsText(facts).join('\n'), /Public domain|Harbor open terms/);
  }
});

test('a derived-view exception grants no data terms, and equal labels keep distinct scopes', () => {
  const only = { terms: [{ label: 'Attribution required', scope: 'derivedView' }] };
  const view = open(withRecords({ own: only, defaults }));
  assert.deepEqual(view.facts.terms.lines, [
    { title: 'Attribution required', says: 'for derived tables' },
  ]);
  const terms = ['data', 'portalText', 'derivedView'].map((scope) => ({
    scope,
    label: 'Credit us',
  }));
  const all = open(withRecords({ defaults: { terms } }));
  assert.deepEqual(
    all.facts.terms.lines.map((item) => item.says),
    ['for the data', 'for the descriptions', 'for derived tables'],
  );
});

test('a stated fact reads the same in the prompt, the plain text, copied code and the citation', () => {
  const view = open(withRecords(records));
  const file = { url: 'https://harbor.example/a.parquet', says: 'Parquet file' };
  const shown = { ...view, downloads: [file] };
  const python = waysToUse(shown, view.link)
    .find((way) => way.name === 'Python')!
    .text.replace(/\n# /g, ' ');
  const texts = [
    datasetPrompt(view, site).text,
    datasetText(site, view, { own: { joins: [], entries: [] } }),
    python,
  ];
  for (const said of [
    'Harbor Office (named as a source). https://harbor.example/',
    'Data updated March 9, 2026.',
    'The north quay.',
    'Boats under five meters.',
    'Harbor open terms (for the data). https://harbor.example/terms',
  ])
    for (const text of texts) assert.ok(text.includes(said), said);
  /* Publishers can work this out from a table's name, so it is not passed on as something they said. */
  for (const text of texts) assert.doesNotMatch(text, /Weekly/);
  assert.match(
    view.citation,
    /^Harbor Office\. .* Data updated March 9, 2026\. .*From Corner Shop\./,
  );
});

test('a date about one version beats the date about the dataset', () => {
  const { facts } = open(withRecords(records));
  assert.equal(facts.updated.short, 'Data updated March 9, 2026');
  assert.doesNotMatch(lineText(facts.updated.lines[0]!), /January/);
});

test('the day a catalog listed a copy is never told as the day the data was updated', () => {
  const snapshot = shop((catalog) => {
    const version = catalog.versions.find((item) => /daily-revenue/.test(item.dataset))!;
    catalog.releases = [{ id: 'urn:r', members: [version.id] }] as never;
    catalog.selections = [{ release: 'urn:r', observedAt: '2026-12-21T18:04:31Z' }] as never;
  });
  const { updated } = open(snapshot).facts;
  assert.equal(updated.stated, false);
  assert.equal(updated.short, 'Listed in the catalog December 21, 2026');
  assert.doesNotMatch(open(snapshot).citation, /December 21/);
});

test('the day files were published is never told as the day the data was updated', () => {
  const view = open(
    shop((catalog) => {
      const version = catalog.versions.find((item) => /daily-revenue/.test(item.dataset))!;
      version.dates = { publishedAt: '2026-12-22T03:00:00Z' };
    }),
  );
  const { updated } = view.facts;
  assert.equal(updated.stated, false);
  assert.equal(updated.short, 'Files published December 22, 2026');
  assert.match(view.citation, /Files published December 22, 2026\./);
  assert.doesNotMatch(view.citation, /updated/i);
});

test('a citation is short enough to read, and the exact copy stays one step away', () => {
  const view = open(shop());
  assert.doesNotMatch(view.citation, /[\da-f]{16,}|urn:|snapshot=/);
  assert.match(view.citation, /\/dataset\?catalog=shop&dataset=daily-revenue$/);
  assert.match(view.link, /snapshot=a{64}/);
});

test('the steps a publisher writes down between its datasets are used on every page', () => {
  const snapshot = shop((catalog) => {
    const assembly = catalog.extensions!['urn:ddk:catalog:assembly'] as Record<string, unknown>;
    assembly.projectExtensions = [
      {
        project: catalog.project,
        namespace: '',
        extensions: {
          'urn:ddk:lineage:derivations': [
            { upstream: 'orders', downstream: 'daily-revenue' },
            { upstream: 'not-listed', downstream: 'daily-revenue' },
            { upstream: 'daily-revenue', downstream: 'daily-revenue' },
          ],
        },
      },
    ];
  });
  assert.deepEqual(compactCatalog(snapshot).builtFrom, [['shop/daily-revenue', ['shop/orders']]]);
  const { source } = open(snapshot).facts;
  assert.equal(source.stated, true);
  assert.match(source.short, /^Built from “/);
  /* Knowing the step before is not knowing who first recorded it. */
  assert.match(source.lines.map(lineText).join(' '), /no entry for the original source/);
});

test('the publisher’s note goes with the facts in full, to people and to assistants', () => {
  const purpose = 'Sales by day. Starts on July 13, 2026. Earlier days aren’t included.';
  const snapshot = shop((catalog) => {
    const dataset = catalog.datasets.find((item) => item.alias === 'daily-revenue')!;
    dataset.contract = { description: { purpose, usage: 'Add days, not rows.' } };
  });
  const view = open(snapshot);
  assert.deepEqual(view.facts.note, [purpose, 'Add days, not rows.']);
  const { text } = datasetPrompt(view, site);
  assert.ok(text.includes(purpose) && text.includes('Add days, not rows.'));
  /* Prose is shown, never read as a stated fact. */
  assert.equal(view.facts.covers.stated, false);
});

test('each download shows only the SHA-256 bound to its own file', () => {
  const url = 'https://files.example/totals.parquet';
  const sha256 = '1234abcd'.repeat(8);
  const snapshot = shop();
  const { versions, representations } = snapshot.catalog;
  const version = versions.find((v) => v.id === open(snapshot).version)!;
  const file = representations.find((r) => r.version === version.id)!;
  file.location = url;
  version.reference!.value = { location: url, sha256 };
  const other = { ...file, id: 'other', location: 'https://files.example/other.parquet' };
  representations.push(other);
  const hashes = () => open(snapshot).downloads.map((download) => download.sha256);
  assert.deepEqual(hashes(), [sha256, undefined]);
  // An inventory digest, a different member, and a record digest cannot stand in for file bytes.
  file.members = [{ path: 'part-1.parquet', sha256 }];
  other.members = [{ path: other.location, sha256: 'b'.repeat(64) }];
  assert.deepEqual(hashes(), [undefined, 'b'.repeat(64)]);
  delete file.members;
  version.reference!.value = { location: url, sha256: 'not-a-sha256' };
  other.sourceMode = 'live_external';
  assert.deepEqual(hashes(), [undefined, undefined]);
  version.reference!.value = { sha256 };
  assert.deepEqual(hashes(), [undefined, undefined]);
  version.referenceDisclosure = 'withheld';
  assert.deepEqual(open(snapshot).downloads, []);
});
