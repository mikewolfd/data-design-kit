/** Small things on the pages that said, offered or ordered something wrong. */
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { createElement } from 'react';
import { Answer } from '../../src/components/screens/Answer';
import { Ask, openingQuestion } from '../../src/components/screens/Ask';
import { openingPlain, questionsOf, type Plain, type Question } from '../../src/lib/screens/ask';
import { bestFirst, measuredLine, measuredNote, type Entry } from '../../src/lib/screens/compact';
import type { Column } from '../../src/lib/screens/names';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';
import { titledLeads, type DatasetPage } from '../../src/server/page';
import { Looked } from '../../style-guide/src/components/Looked';

const column = (name: string, type: string) => ({ name, type, label: name }) as Column;
const table = (amounts: string[], texts: string[]) =>
  ({
    counts: [column('year', 'integer')],
    amounts: amounts.map((name) => column(name, 'number')),
    texts: texts.map((name) => column(name, 'string')),
  }) as Plain;

test('a share that only the link’s note states is passed on in the publisher’s words', () => {
  assert.equal(
    measuredNote(
      'Drugs in both programs (212 of 799 keys matched). Measured 2026-12-03 against live files; receipt docs/x.json.',
    ),
    'The publisher measured this on December 3, 2026: “Drugs in both programs (212 of 799 keys matched)”',
  );
  assert.equal(
    measuredNote('Holds every edition since 1995. Measured 2026-09-27 on a snapshot.'),
    'The publisher measured this on September 27, 2026, but its note doesn’t say how many rows matched',
  );
  assert.equal(measuredNote('212 of 799 keys might match.'), undefined);
  assert.equal(measuredNote(undefined), undefined);

  const dateOnly = measuredNote('Measured 2026-04-01 on a snapshot.');
  assert.equal(
    measuredLine([dateOnly, undefined]),
    'The publisher noted measuring at least one of these links, without saying how many rows matched.',
  );
  assert.equal(
    measuredLine([measuredNote('5 of 10 rows matched. Measured 2026-04-01.'), undefined]),
    'How many rows match has been measured for some of these links.',
  );
  assert.equal(measuredLine([undefined]), 'How many rows match has not been measured.');
  assert.equal(
    measuredLine([dateOnly]),
    'The publisher measured this on April 1, 2026, but its note doesn’t say how many rows matched.',
  );
  /* Whitespace-heavy notes without "Measured" return undefined quickly (no quadratic backtracking). */
  const start = performance.now();
  assert.equal(measuredNote(`${' '.repeat(20_000)}no date here`), undefined);
  assert.ok(performance.now() - start < 50);
});

test('Ask opens on a ranking only where a name and an amount make one', () => {
  assert.equal(openingPlain(table(['total_spending_usd'], ['brand_name'])), 'most');
  assert.equal(openingPlain(table(['entry_ordinal'], ['brand_name'])), 'count');
  assert.equal(openingPlain(table(['total_spending_usd'], ['notes'])), 'count');
  assert.equal(openingPlain(undefined), undefined);
});

test('Ask never opens on a question that waits for an ID', () => {
  const waits = {
    id: 'waits',
    title: 'Names of one organization',
    run: { bindings: {} },
    blanks: [{ name: 'org_id', label: 'Org ID', type: 'string', start: '', required: true }],
  } as unknown as Question;
  const plain = table([], ['name']);
  assert.equal(openingQuestion([waits], plain, null)!.id, 'count');
  assert.equal(openingQuestion([waits], plain, 'waits')!.id, 'waits');
  assert.equal(openingQuestion([waits], undefined, null)!.id, 'waits');
  const ready = { ...waits, id: 'ready', blanks: [{ ...waits.blanks[0]!, start: 'org-1' }] };
  assert.equal(openingQuestion([waits, ready], plain, null)!.id, 'ready');
});

test('an empty box for an ID names the table that lists it by name', async () => {
  const store = new CatalogStore([
    {
      ...fixturePins.find(({ id }) => id === 'grants')!,
      directory: resolve('fixtures/grants'),
      mode: 'fixture',
    },
  ]);
  const snapshot = structuredClone(await store.snapshot('grants'));
  const recipe = snapshot.catalog.recipes[0]!;
  const input = Object.values(recipe.inputs).find((item) => typeof item === 'string') as string;
  const dataset = snapshot.catalog.datasets.find(({ alias, id }) => [alias, id].includes(input))!;
  recipe.parameters = {
    type: 'object',
    properties: { org_id: { type: 'string' } },
    required: ['org_id'],
  };
  recipe.parameterOrder = ['org_id'];
  const found = () => questionsOf(snapshot).find(({ id }) => id === recipe.id)!.blanks[0]!;
  const fields = snapshot.definitions[dataset.alias]!.properties!;
  fields.push({ ...fields[0]!, name: 'org_id' }, { ...fields[0]!, name: 'display_name' });
  assert.equal(found().find?.key, `grants/${dataset.alias}`);
  recipe.parameters.properties = { org_id: { type: 'string', examples: ['org-1'] } };
  assert.equal(found().find, undefined);
  /* A metadata-only/unreadable dataset must never be linked as a row lookup table. */
  recipe.parameters.properties = { org_id: { type: 'string' } };
  snapshot.capabilities.read = false;
  for (const rep of snapshot.catalog.representations) rep.availability = 'unavailable';
  assert.equal(found().find, undefined);
});

test('a list opens on tables with rows and plain names, then the best connected', () => {
  const entry = (id: string, title: string, joins: number, rows = true) =>
    ({ id: `c/${id}`, title, joins, rows }) as Entry;
  assert.deepEqual(
    [
      entry('closed', 'A closed table', 90, false),
      entry('alfin_county_units', 'Alfin county units', 40),
      entry('county_list', 'Counties', 2),
      entry('awards', 'Federal awards', 9),
    ]
      .sort(bestFirst)
      .map(({ title }) => title),
    ['Federal awards', 'Counties', 'Alfin county units', 'A closed table'],
  );
});

test('linking tables that were searched are said, and still counted apart', () => {
  const says = (linking?: number) =>
    renderToStaticMarkup(
      createElement(Looked, {
        looks: [{ publisher: 'A', state: 'done', datasets: 1, ...(linking ? { linking } : {}) }],
      }),
    );
  assert.match(says(1), /columns of 1 dataset and 1 linking table</);
  assert.match(says(), /columns of 1 dataset</);
});

test('a column that leads to another catalog’s table shows the title that table has there', async () => {
  const store = new CatalogStore([
    {
      ...fixturePins.find(({ id }) => id === 'grants')!,
      directory: resolve('fixtures/grants'),
      mode: 'fixture',
    },
  ]);
  const page = {
    container: { provider: 'node-local', catalogService: store },
    snapshot: { id: 'elsewhere' },
    view: {
      leads: {
        program: { title: 'Programs', key: 'grants/programs' },
        gone: { title: 'Gone away', key: 'missing/table' },
      },
    },
  } as unknown as DatasetPage;
  assert.deepEqual(await titledLeads(page), {
    program: { title: 'Synthetic grant programs', key: 'grants/programs' },
    gone: { title: 'Gone away', key: 'missing/table' },
  });

  /* Deduplicates external catalog loads and skips fetches when every lead stays in the same catalog. */
  const requested: string[] = [];
  const counted = {
    container: {
      provider: 'cloudflare',
      catalogService: {
        snapshot: async (id: string) => {
          requested.push(id);
          return store.snapshot(id);
        },
      },
    },
    snapshot: { id: 'elsewhere' },
    view: {
      leads: {
        program: { title: 'Programs', key: 'grants/programs' },
        other: { title: 'Other', key: 'grants/awards' },
      },
    },
  } as unknown as DatasetPage;
  await titledLeads(counted);
  assert.deepEqual(requested, ['grants']);

  requested.length = 0;
  const localOnly = {
    ...counted,
    snapshot: { id: 'grants' },
  } as unknown as DatasetPage;
  assert.deepEqual(await titledLeads(localOnly), localOnly.view.leads);
  assert.deepEqual(requested, []);
});

test('Ask opens on the server for a table that starts with a ranking', () => {
  const plain = {
    ...table(['total_spending_usd'], ['brand_name']),
    table: 'spending',
    title: 'Drug spending',
    binding: { datasetId: 'a', versionId: 'b', representationId: 'c' },
    here: true,
    shown: ['brand_name'],
  } as Plain;
  const page = renderToString(
    createElement(Ask, {
      catalog: 'c',
      sha256: 'd',
      questions: [],
      plain,
      sql: false,
      inBrowser: true,
      assistant: false,
      labels: {},
      counted: {},
      guides: [],
      near: [],
      about: 'c/spending',
      dataset: 'Drug spending',
    }),
  );
  assert.match(page, /Which rows have the/);
  assert.match(page, /ORDER BY &quot;total_spending_usd&quot; DESC/);
});

test('a ranking’s sentence names its top row as the table below it does', () => {
  const cols = (names: string[]) =>
    names.map((name) => ({
      ...column(name, name === 'spending' ? 'number' : name === 'day' ? 'date' : 'string'),
      label: name,
    }));
  const render = (data: Record<string, unknown>[], order: ReturnType<typeof cols>) =>
    renderToStaticMarkup(
      createElement(Answer, {
        rows: data as never,
        columns: order,
        more: false,
        labels: {},
        end: { column: 'spending', way: 'highest' },
        none: 'No rows match',
        file: 'ranking',
        filter: [],
      }),
    );

  // 1. brand_name leads (distinct rows so <= 50% repeat guard keeps it; generic_name still wins nameColumn via spacing).
  const brandColumns = cols(['brand_name', 'spending', 'generic_name']);
  const brandRows = [
    { brand_name: 'Eliquis', spending: 90, generic_name: 'Apixaban' },
    { brand_name: 'Ozempic', spending: 80, generic_name: 'Semaglutide injection' },
    { brand_name: 'Keytruda', spending: 70, generic_name: 'Insulin glargine' },
  ];
  assert.match(render(brandRows, brandColumns), /Eliquis has the highest, 90/);

  // 2. Numeric or date column first falls back cleanly to the best name column.
  assert.match(
    render(brandRows, [brandColumns[1]!, brandColumns[2]!, brandColumns[0]!]),
    /Apixaban has the highest, 90/,
  );
  const dateRows = brandRows.map((row, at) => ({ ...row, day: `2026-0${at + 1}-01` }));
  assert.match(
    render(dateRows, cols(['day', 'spending', 'generic_name', 'brand_name'])),
    /Apixaban has the highest, 90/,
  );

  // 3. Short code/ID first falls back to agency_name.
  const codeRows = [
    { agency_code: 'HHS', spending: 90, agency_name: 'Health and Human Services' },
    { agency_code: 'DOT', spending: 80, agency_name: 'Department of Transportation' },
    { agency_code: 'EPA', spending: 70, agency_name: 'Environmental Protection Agency' },
  ];
  assert.match(
    render(codeRows, cols(['agency_code', 'spending', 'agency_name'])),
    /Health and Human Services has the highest, 90/,
  );

  // 4. first_name before last_name falls back to last_name.
  const peopleRows = [
    { first_name: 'Ada', spending: 90, last_name: 'Lovelace' },
    { first_name: 'Grace', spending: 80, last_name: 'Hopper' },
    { first_name: 'Alan', spending: 70, last_name: 'Turing' },
  ];
  assert.match(
    render(peopleRows, cols(['first_name', 'spending', 'last_name'])),
    /Lovelace has the highest, 90/,
  );

  // 5. Mostly-constant first column ("Overall" on 90% of rows) falls back to brand_name.
  const overallRows = Array.from({ length: 10 }, (_, at) => ({
    manufacturer_name: at === 9 ? 'Other Corp' : 'Overall',
    spending: 100 - at,
    brand_name: `Drug ${at}`,
  }));
  assert.match(
    render(overallRows, cols(['manufacturer_name', 'spending', 'brand_name'])),
    /Drug 0 has the highest, 100/,
  );

  // 6. Null on rows[0] (populated on other rows) falls back to generic_name.
  const nullTopRows = [
    { brand_name: null, spending: 90, generic_name: 'Apixaban' },
    { brand_name: 'Ozempic', spending: 80, generic_name: 'Semaglutide' },
    { brand_name: 'Keytruda', spending: 70, generic_name: 'Pembrolizumab' },
  ];
  assert.match(render(nullTopRows, brandColumns), /Apixaban has the highest, 90/);

  // 7. Empty columns array never crashes.
  assert.match(render(brandRows, []), /The highest is 90/);
});
