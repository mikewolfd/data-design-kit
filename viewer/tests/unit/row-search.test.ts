/** Row search from the reader's request to the stored rows. Only the search engine and the bucket are stand-ins. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import {
  extractH6CardFields,
  limits,
  lookup,
  sanitizeCardExcerpt,
  sanitizeSearchAnswerCards,
  sanitizeWireRowCardFields,
  type RowTable,
} from '../../search-server/rows';
import {
  resolveSubrequestBudgets,
  rowSearchWorker,
  searchGraphWorker,
} from '../../search-server/serve';
import type { CatalogSnapshot } from '../../src/domain/types';
import { CATALOG_INDEX_OFFERS_EXT } from '../../src/lib/offers';
import {
  isImplicitSuperIndexRequest,
  loadCrossCatalogSnapshots,
  rowsMentioning,
} from '../../src/server/cross-catalog';
import type {
  CatalogServicePort,
  SearchEnginePort,
  SereneDbSearchRequestInput,
} from '../../src/server/ports';
import { RowSearch } from '../../src/server/row-search';
import { ASSEMBLY } from '../../src/server/shared';

type Row = [key: (string | number)[], title: string, body?: string, date?: string, link?: string];
type Shelf = Record<string, { rows: Row[]; table?: Partial<RowTable> }>;

const ships: Row[] = [
  [['S-1'], 'Swift Current', 'Brest harbour'],
  [['S-2'], 'Swift', 'Élan vital, seen near Brest', '2026-01-02', 'https://ships.example/2'],
  [['S-3'], 'Current Affairs', 'Lorient'],
];
const shelf: Shelf = { ships: { rows: ships }, ports: { rows: [[[7], 'Brest', 'Swift water']] } };

const describe = (dataset: string, more: Partial<RowTable> = {}): RowTable => ({
  dataset,
  datasetId: `urn:${dataset}`,
  versionId: 'v1',
  key: ['id'],
  title: 'name',
  text: ['note'],
  index: `${dataset}-index`,
  rows: 3,
  long: 0,
  ...more,
});

/** A catalog that holds the shelf's tables. `hides` names a column of each table that is not public. */
function snapshot(id: string, names = ['ships', 'ports'], own = true, hides?: string) {
  const datasets = names.map((alias) => ({
    alias,
    id: `urn:${alias}`,
    ...(hides && { withheldColumns: [hides] }),
  }));
  const disclosedDefinitionPaths = Object.fromEntries(
    names.map((alias) => [alias, ['id', 'name', 'note'].map((field) => [{ field }])]),
  );
  return {
    id,
    title: id.toUpperCase(),
    audience: 'public',
    definitions: Object.fromEntries(
      names.map((alias) => [
        alias,
        { properties: ['id', 'name', 'note'].map((name) => ({ name, logicalType: 'string' })) },
      ]),
    ),
    catalog: {
      id: `urn:${id}`,
      extensions: { [ASSEMBLY]: { disclosedDefinitionPaths } },
      datasets,
      releases: [],
      versions: names.map((dataset) => ({ id: 'v1', dataset, retention: 'present' })),
      representations: names.map((dataset) => ({
        id: `${dataset}-file`,
        version: 'v1',
        availability: 'available',
      })),
    },
    ...(own && { rowSearchUrl: `https://rows.example/${id}` }),
  } as unknown as CatalogSnapshot;
}

/** The search server with one catalog in its bucket. `asked` keeps what the search engine was sent. */
function server(tables = shelf, id = 'sea') {
  const asked: { query: string; folder: string }[] = [];
  const current = {
    schema_version: 'ddk-row-search-v1',
    catalog: `urn:${id}`,
    tables: Object.entries(tables).map(([name, { table }]) => describe(name, table)),
  };
  const worker = rowSearchWorker(async (_bucket, folder, query, limit) => {
    asked.push({ query, folder });
    const name = /\/(\w+)-index$/.exec(folder)![1]!;
    return tables[name]!.rows.slice(0, limit).map(([key, title, body = '', date = '', link = '']) =>
      JSON.stringify([key, title, body, date, link, title === 'Swift' ? 'elan' : '']),
    );
  });
  const bucket = {
    get: async (key: string) =>
      key === `${id}/current.json` ? { json: async () => current } : null,
  };
  const fetcher = (async (url: string, init: RequestInit) =>
    worker.fetch(new Request(url, init), { ROW_SEARCH_BUCKET: bucket }, {})) as typeof fetch;
  return { fetcher, asked };
}

const none = {
  isConfigured: () => false,
  search: async () => ({ results: ['other'] }),
  searchAll: async () => ({ results: ['other'], hasMore: false }),
} as unknown as SearchEnginePort;

type Answer = {
  results: { title: string; locator: Record<string, unknown> }[];
  hasMore: boolean;
  skippedCatalogs?: { catalogId: string; reason: string }[];
};
const ask = async (
  request: SereneDbSearchRequestInput,
  sea = snapshot('sea'),
  { fetcher }: { fetcher: typeof fetch; asked?: unknown } = server(),
) => (await new RowSearch(none, undefined, fetcher).search(request, { snapshot: sea })) as Answer;
const titles = ({ results }: Answer) => results.map(({ title }) => title);

test('an exact name comes first, and each hit names the row it opens', async () => {
  const found = await ask({ query: 'swift' });
  assert.deepEqual(titles(found), ['Swift', 'Swift Current', 'Brest']);
  assert.deepEqual(found.results[0], {
    title: 'Swift',
    publication_date: '2026-01-02',
    source_url: 'https://ships.example/2',
    snippet: { text: 'Élan vital, seen near Brest', spans: [] },
    locator: {
      catalogId: 'sea',
      catalogTitle: 'SEA',
      dataset: 'ships',
      datasetId: 'urn:ships',
      primaryKey: { id: 'S-2' },
      versionId: 'v1',
    },
  });
  assert.deepEqual([found.hasMore, found.skippedCatalogs], [false, undefined]);
});

test('a row needs every word unless any will do, and accents and case do not matter', async () => {
  assert.deepEqual(titles(await ask({ query: 'BREST élan' })), ['Swift']);
  assert.deepEqual(titles(await ask({ query: 'elan' })), ['Swift']);
  assert.equal(titles(await ask({ query: 'brest elan', matching: 'any' })).length, 4);
  assert.deepEqual(titles(await ask({ query: 's-3' })), ['Current Affairs']);
});

test('a code is looked up in its parts and in one piece', () => {
  assert.equal(lookup('106-hr-3244'), '106 hr 3244 106hr3244');
  assert.equal(lookup('Jean-Luc Élan'), 'jean luc elan');
});

test('one table is searched on its own, and pages follow each other', async () => {
  const sea = server();
  const found = await ask({ query: 'brest', dataset: 'ports' }, undefined, sea);
  assert.deepEqual(titles(found), ['Brest']);
  assert.deepEqual(
    sea.asked.map(({ folder }) => folder),
    ['sea/ports-index'],
  );
  const pages = await Promise.all([1, 2, 3].map((page) => ask({ query: 'swift', limit: 1, page })));
  assert.deepEqual(pages.map(titles), [['Swift'], ['Swift Current'], ['Brest']]);
  assert.deepEqual(
    pages.map(({ hasMore }) => hasMore),
    [true, true, false],
  );
});

test('a full list of candidates without a match is never told as none', async () => {
  const many = Array.from({ length: limits.candidates }, (_, at): Row => [[at], 'Swift boat']);
  const crowded = server({ ships: { rows: many } });
  const missed = await ask({ query: 'swift otter' }, undefined, crowded);
  assert.deepEqual(missed.results, []);
  assert.deepEqual(missed.skippedCatalogs, [{ catalogId: 'sea', reason: 'similar_rows_unread' }]);
  assert.equal((await ask({ query: 'boat', limit: 50 }, undefined, crowded)).hasMore, true);
});

test('a table that changed since its index is named, and one that hides a column is not shown', async () => {
  const reasons = async (table: Partial<RowTable>, hides?: string) => {
    const found = await ask(
      { query: 'swift' },
      snapshot('sea', ['ships'], true, hides),
      server({ ships: { rows: ships, table } }),
    );
    return [
      found.results.length,
      found.skippedCatalogs?.map(({ reason }) => reason),
      (found as Record<string, unknown>).tableNotices,
    ];
  };
  assert.deepEqual(await reasons({ versionId: 'v0' }), [2, ['ships:older_index'], undefined]);
  assert.deepEqual(await reasons({ live: true }), [2, ['ships:older_index'], undefined]);
  assert.deepEqual(await reasons({ long: 1 }), [
    2,
    undefined,
    [{ catalogId: 'sea', reason: 'ships:long_rows' }],
  ]);
  assert.deepEqual(await reasons({}, 'note'), [0, ['ships:hidden_columns'], undefined]);
  assert.deepEqual(await reasons({ datasetId: 'urn:other' }), [
    0,
    ['ships:hidden_columns'],
    undefined,
  ]);
});

test('what the row search cannot do is refused, never left out', async () => {
  for (const extra of [
    { filters: { port: ['Brest'] } },
    { must: ['Brest'] },
    { resultMode: 'by_collection' as const },
    { limit: 51 },
    { page: 0 },
    { query: 'x'.repeat(limits.query + 1) },
    { query: ' ' },
    { query: '?!' },
  ])
    await assert.rejects(ask({ query: 'swift', ...extra }), { code: 'invalid_search_request' });
  await assert.rejects(ask({ query: 'swift', dataset: 'whales' }), { code: 'search_not_indexed' });
  await assert.rejects(ask({ query: 'swift' }, snapshot('lake')), { code: 'search_not_indexed' });
  const engine = new RowSearch(none, undefined, server().fetcher);
  await assert.rejects(engine.facets({ query: 'x' }, { snapshot: snapshot('sea') }), {
    code: 'search_not_supported',
  });
});

test('a date filter goes to the ordinary search, or is refused with what to do instead', async (t) => {
  const warned = t.mock.method(console, 'warn', () => {});
  const refusing = (capabilities: string[]) =>
    (async (url: string) =>
      url.endsWith('/capabilities')
        ? Response.json({ schema_version: 'ddk-search-graph-v2', capabilities })
        : Response.json({ problem: 'unsupported' }, { status: 501 })) as typeof fetch;
  const dated = { query: 'swift', date_from: '2026-01-01' };
  const sea = snapshot('sea');
  const search = (others: SearchEnginePort, fetcher: typeof fetch, request: object = dated) =>
    new RowSearch(others, undefined, fetcher).search(request, { snapshot: sea });
  const working = { ...none, isConfigured: () => true };
  const nothing = { ...working, search: async () => ({ results: [], hasMore: false }) };
  const unable = { ...working, search: async () => Promise.reject(new Error('No dates here.')) };
  const left = [{ catalogId: 'sea', reason: 'unsupported_date_field' }];
  const skipping = { ...working, search: async () => ({ results: [], skippedCatalogs: left }) };
  /* One offers dates and then refuses, one doesn't offer them, and one is of the first kind. */
  for (const fetcher of [refusing(['sparse', 'dates']), refusing(['sparse']), server().fetcher]) {
    assert.deepEqual((await search(working, fetcher)).results, ['other']);
    assert.deepEqual((await search(nothing, fetcher)).results, []);
    for (const others of [none, unable, skipping])
      await assert.rejects(search(others, fetcher), {
        code: 'search_not_supported',
        message: /can't filter by date.*filter on its date column/,
      });
  }
  await assert.rejects(search(working, refusing(['sparse']), { query: 'swift' }), {
    code: 'search_not_supported',
  });
  assert.equal(warned.mock.callCount(), 0);
});

const bills: Row[] = [
  [['119-hr-6505'], 'Next Generation 9-1-1 Act', 'Forwarded in the 119 Congress, HR 1'],
  [['119-hr-5584'], 'LIFT AI Act', 'Follows 119-hr-1'],
  [['119-hr-1'], 'Reconciliation'],
];
/** A newer search server: ranks rows by how many of the words they hold and needs them all, as the index has them. */
function newerServer(rows: Row[], part: object = {}) {
  const asked: { query: string; limit: number; page: number }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    if (url.endsWith('/capabilities'))
      return Response.json({ schema_version: 'ddk-search-graph-v2', capabilities: ['sparse'] });
    const question = JSON.parse(String(init.body)) as (typeof asked)[number];
    asked.push(question);
    /* Unlike the site, the server keeps accents, but the index holds both spellings. */
    const wanted = question.query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const found = rows.filter(([key, title, body = '']) => {
      const text = [...key, title, body].join(' ');
      const held = new Set(`${lookup(text)} ${text.toLowerCase()}`.match(/[\p{L}\p{N}]+/gu));
      return wanted.every((word) => held.has(word));
    });
    // The v2 engine promotes a matching primary key before it slices the page.
    const exact = ([key]: Row) =>
      key.length === 1 && String(key[0]).toLowerCase() === question.query.toLowerCase();
    found.sort((a, b) => Number(exact(b)) - Number(exact(a)));
    const end = question.page * question.limit;
    return Response.json({
      catalog: 'urn:sea',
      tables: [describe('ships')],
      rows: found
        .slice(end - question.limit, end)
        .map(([key, title]) => ({ dataset: 'ships', key, title })),
      more: found.length > end,
      ...part,
    });
  }) as typeof fetch;
  return { fetcher, asked };
}

test('an identifier finds the row with that key first, never rows that only share its parts', async () => {
  const find = async (request: SereneDbSearchRequestInput, rows = bills) => {
    const found = (await ask(request, undefined, newerServer(rows))) as Answer & {
      exactMatch?: boolean;
    };
    return [
      found.results.map(({ locator }) => Object.values(locator.primaryKey!)[0]),
      found.exactMatch,
      found.hasMore,
    ];
  };
  assert.deepEqual(await find({ identifier: '119-hr-1' }), [
    ['119-hr-1', '119-hr-5584'],
    true,
    false,
  ]);
  assert.deepEqual(await find({ identifier: '119-HR-1', limit: 1 }), [['119-hr-1'], true, true]);
  assert.deepEqual(await find({ identifier: '119-hr-1', limit: 1, page: 2 }), [
    ['119-hr-5584'],
    true,
    false,
  ]);
  // Without such a row, the answer says that the rows only mention it, or that there are none.
  assert.deepEqual(await find({ identifier: '119-hr-1' }, bills.slice(0, 2)), [
    ['119-hr-5584'],
    false,
    false,
  ]);
  assert.deepEqual(await find({ identifier: '119-hr-2' }), [[], false, false]);
  // The row can rank below more mentions than are read, or be in a table that was left out, so nothing is claimed.
  const mentions = Array.from({ length: 51 }, (_, i): Row => [[`v-${i}`], 'Vote', 'On 119-hr-1']);
  const [, unsure, more] = await find({ identifier: '119-hr-1' }, [...mentions, ...bills]);
  assert.deepEqual([unsure, more], [undefined, true]);
  for (const part of [{ unread: true }, { unreadTables: ['ports'] }, { degraded: true }]) {
    const { fetcher } = newerServer([], part);
    const found = await ask({ identifier: '119-hr-1' }, undefined, { fetcher });
    assert.ok(!('exactMatch' in found), JSON.stringify(part));
  }
  // Words asked with it still count.
  assert.deepEqual(await find({ identifier: '119-hr-1', query: 'lift' }), [
    ['119-hr-5584'],
    false,
    false,
  ]);
});

test('several catalogs know that no row has the identifier only when each of them was read', async () => {
  const { fetcher } = newerServer([]);
  const all = async (lake: () => Promise<Response>) => {
    const engine = new RowSearch(none, undefined, (async (url: string, init: RequestInit) => {
      if (!url.includes('/lake')) return fetcher(url, init);
      return url.endsWith('/capabilities') ? fetcher(url, init) : lake();
    }) as typeof fetch);
    return (await engine.searchAll({ catalogIds: 'all', identifier: '119-hr-1' }, {
      snapshots: [snapshot('sea'), snapshot('lake')],
    } as never)) as { exactMatch?: boolean };
  };
  const empty = { catalog: 'urn:lake', tables: [], rows: [], more: false };
  assert.equal((await all(async () => Response.json(empty))).exactMatch, false);
  const down = async () => Response.json({ problem: 'broken' }, { status: 503 });
  assert.equal((await all(down)).exactMatch, undefined);
});

test('an identifier the row search cannot look up goes to the ordinary search, or is refused', async () => {
  const working = { ...none, isConfigured: () => true };
  const { fetcher, asked } = newerServer(bills);
  const search = (others: SearchEnginePort, identifier: string) =>
    new RowSearch(others, undefined, fetcher).search({ identifier }, { snapshot: snapshot('sea') });
  for (const identifier of ['Public Law 119-21', 'by-slug', '?!']) {
    assert.deepEqual((await search(working, identifier)).results, ['other']);
    await assert.rejects(search(none, identifier), {
      code: 'search_not_supported',
      message: /can look up an identifier only if.*filter on the column that holds it/,
    });
  }
  assert.equal(asked.length, 0);
});

test('a search for only a code puts the row with that key first and keeps the others', async () => {
  const find = async (request: SereneDbSearchRequestInput) => {
    const server = newerServer(bills);
    const found = await ask(request, undefined, server);
    assert.equal(server.asked.length, 1);
    return [
      found.results.map(({ locator }) => Object.values(locator.primaryKey!)[0]),
      found.hasMore,
    ];
  };
  assert.deepEqual(await find({ query: '119-hr-1', limit: 1 }), [['119-hr-1'], true]);
  assert.deepEqual(await find({ query: '119-hr-1', limit: 1, page: 2 }), [['119-hr-6505'], true]);
  assert.deepEqual(await find({ query: '119-hr-1', limit: 1, page: 3 }), [['119-hr-5584'], false]);
  assert.deepEqual(await find({ query: '9-1-1' }), [['119-hr-6505'], false]);
});

test('a name typed with accents also finds the rows that leave them out', async () => {
  const people: Row[] = [
    [['a'], 'José García'],
    [['b'], 'Jose Garcia'],
    [['c'], '한국 García'],
  ];
  for (const query of ['josé garcía', 'jose garcia', 'JOSE\u0301 GARCI\u0301A'])
    assert.deepEqual(titles(await ask({ query }, undefined, newerServer(people))), [
      'José García',
      'Jose Garcia',
    ]);
  assert.deepEqual(titles(await ask({ query: '한국 garcía' }, undefined, newerServer(people))), [
    '한국 García',
  ]);
});

test('a row search that fails is logged without the words asked, though another one answers', async (t) => {
  const warned = t.mock.method(console, 'warn', () => {});
  const down = (async () => Response.json({ problem: 'broken' }, { status: 503 })) as typeof fetch;
  const working = { ...none, isConfigured: () => true };
  const engine = new RowSearch(working, undefined, down);
  const found = await engine.search({ query: 'swift' }, { snapshot: snapshot('sea') });
  assert.deepEqual(found.results, ['other']);
  const [call] = warned.mock.calls;
  assert.match(JSON.stringify(call!.arguments), /"catalog":"sea","reason":"search_unavailable"/);
  assert.doesNotMatch(JSON.stringify(call!.arguments), /swift/);
});

test('a server that fails, or answers for another catalog, is an error', async () => {
  const answers: (() => Promise<Response>)[] = [
    async () => Promise.reject(new Error('down')),
    async () => new Response('<html>', { status: 502 }),
    async () => Response.json({ problem: 'broken' }, { status: 503 }),
    async () => Response.json({ catalog: 'urn:other', tables: [], rows: [], more: false }),
    async () => new Response('x'.repeat(limits.answerBytes + 1)),
  ];
  for (const fetcher of answers)
    await assert.rejects(ask({ query: 'swift' }, undefined, { fetcher, asked: [] }), {
      code: 'search_unavailable',
    });
});

test('catalogs with and without their own row search are searched together', async () => {
  const [sea, lake] = [snapshot('sea'), snapshot('lake', ['ships'], false)];
  const request = { query: 'swift', catalogIds: 'all' as const };
  const all = async (others: SearchEnginePort, snapshots = [sea, lake]) =>
    (await new RowSearch(others, undefined, server().fetcher).searchAll(request, {
      snapshots,
    })) as unknown as { results: unknown[]; skippedCatalogs?: unknown[] };
  const without = await all(none);
  assert.equal(without.results.length, 3);
  assert.deepEqual(without.skippedCatalogs, [{ catalogId: 'lake', reason: 'search_not_indexed' }]);
  const both = await all({ ...none, isConfigured: () => true });
  assert.equal(both.results.length, 4);
  assert.equal(both.results[1], 'other');
  assert.equal(both.skippedCatalogs, undefined);
  assert.deepEqual(await all(none, [lake]), { results: ['other'], hasMore: false });
});

test('a search that gave up on part of its work says so, and names the catalog', async () => {
  const { fetcher } = server();
  const cut = (async (url: string, init: RequestInit) => {
    const response = await fetcher(url, init);
    if (init.method === 'GET') return response;
    return Response.json({ ...((await response.json()) as object), degraded: true });
  }) as typeof fetch;
  const sea = snapshot('sea');
  const said = [{ catalogId: 'sea', reason: 'search_interrupted' }];
  const engine = new RowSearch(none, undefined, cut);
  const one = await engine.search({ query: 'swift' }, { snapshot: sea });
  const all = await engine.searchAll(
    { query: 'swift', catalogIds: 'all' },
    { snapshots: [sea, snapshot('lake', ['ships'], false)] },
  );
  assert.deepEqual([one.degraded, one.skippedCatalogs], [true, said]);
  assert.equal(all.degraded, true);
  assert.deepEqual(all.skippedCatalogs, [
    ...said,
    { catalogId: 'lake', reason: 'search_not_indexed' },
  ]);
  const text = await rowsMentioning(
    {
      list: async () => ({ catalogs: [{ id: 'sea' }] }),
      snapshot: async () => sea,
    } as unknown as CatalogServicePort,
    engine,
    { query: 'nowhere', limit: 5 },
  );
  assert.deepEqual(text, { outcome: 'looked', hits: [], more: false, unread: ['sea'] });
});

test('a table the search did not get through is named, with rows and without', async () => {
  const sea = snapshot('sea');
  const stopped = (rows: object[]) =>
    (async (url: string) =>
      url.endsWith('/capabilities')
        ? Response.json({ schema_version: 'ddk-search-graph-v2', capabilities: ['sparse'] })
        : Response.json({
            schema_version: 'ddk-search-graph-v2',
            catalog: 'urn:sea',
            tables: [describe('ships'), describe('ports')],
            rows,
            more: false,
            unread: true,
            unreadTables: ['ports'],
            degraded: true,
          })) as typeof fetch;
  const skipped = [{ catalogId: 'sea', reason: 'ports:not_fully_searched' }];
  const some = stopped([{ dataset: 'ships', key: ['S-2'], title: 'Swift' }]);
  const working = { ...none, isConfigured: () => true };
  const kept = (await new RowSearch(working, undefined, some).search(
    { query: 'swift' },
    { snapshot: sea },
  )) as Answer;
  assert.deepEqual([titles(kept), kept.hasMore, kept.skippedCatalogs], [['Swift'], true, skipped]);
  const empty = new RowSearch(none, undefined, stopped([]));
  const alone = (await empty.search({ query: 'swift' }, { snapshot: sea })) as Answer;
  assert.deepEqual([alone.results, alone.skippedCatalogs], [[], skipped]);
  /* Without a row, the ordinary search is asked. */
  const other = await new RowSearch(working, undefined, stopped([])).search(
    { query: 'swift' },
    { snapshot: sea },
  );
  assert.deepEqual(other.results, ['other']);
  const service = {
    list: async () => ({ catalogs: [{ id: 'sea' }] }),
    snapshot: async () => sea,
  } as unknown as CatalogServicePort;
  const text = await rowsMentioning(service, new RowSearch(none, undefined, some), {
    query: 'swift',
    limit: 5,
  });
  assert.equal(text.outcome, 'looked');
  assert.deepEqual(text.outcome === 'looked' && text.unread, ['sea/ports']);
});

test('a service binding is used in place of the public address', async () => {
  const { fetcher } = server();
  const closed = (async () => assert.fail('The public address was asked.')) as typeof fetch;
  const engine = new RowSearch(none, { fetch: fetcher as never }, closed);
  const found = (await engine.search({ query: 'swift' }, { snapshot: snapshot('sea') })) as Answer;
  assert.equal(found.results.length, 3);
});

test('a search server that gives up leaves the question to the ordinary search', async () => {
  const down = (async () => Response.json({ problem: 'broken' }, { status: 503 })) as typeof fetch;
  const crowded = server({
    ships: {
      rows: Array.from({ length: limits.candidates }, (_, at): Row => [[at], 'Swift boat']),
    },
  }).fetcher;
  const working = { ...none, isConfigured: () => true };
  const sea = snapshot('sea');
  const search = async (others: SearchEnginePort, fetcher: typeof fetch, extra = {}) =>
    (await new RowSearch(others, undefined, fetcher).search(
      { query: 'swift otter', ...extra },
      { snapshot: sea },
    )) as Answer;
  assert.deepEqual((await search(working, down)).results, ['other']);
  assert.deepEqual((await search(working, crowded)).results, ['other']);
  /* An answer that holds rows is kept. */
  assert.equal((await search(working, server().fetcher, { query: 'swift' })).results.length, 3);

  const together = async (others: SearchEnginePort) =>
    (await new RowSearch(others, undefined, down).searchAll(
      { query: 'swift', catalogIds: 'all' },
      { snapshots: [sea, snapshot('lake', ['ships'], false)] },
    )) as unknown as Answer;
  const both = await together(working);
  assert.deepEqual(both.results, ['other', 'other']);
  assert.equal(both.skippedCatalogs, undefined);

  /* Without a better answer, the first one is told as it was. */
  const empty = { ...working, search: async () => ({ results: [], hasMore: false }) };
  const refusing = {
    ...working,
    search: async () => Promise.reject(new Error('This catalog has no index there.')),
  };
  for (const others of [empty, refusing] as unknown as SearchEnginePort[]) {
    await assert.rejects(search(others, down), { code: 'search_unavailable' });
    assert.deepEqual((await search(others, crowded)).skippedCatalogs, [
      { catalogId: 'sea', reason: 'similar_rows_unread' },
    ]);
  }
  /* A later page comes from the server that gave page 1. */
  assert.deepEqual((await search(working, crowded, { page: 2 })).results, ['other']);
  const past = await search(working, crowded, { query: 'swift', page: 2, limit: 50 });
  assert.deepEqual(
    [past.results, past.skippedCatalogs],
    [[], [{ catalogId: 'sea', reason: 'similar_rows_unread' }]],
  );
  /* A cursor from one server means nothing to the other. */
  await assert.rejects(search(working, down, { after: 'x' }));
});

test('a new catalog release does not stop a search of tables it left alone', async () => {
  const [indexed, now] = ['a'.repeat(64), 'b'.repeat(64)];
  const found = (versionId: string) => {
    const fetcher = (async (url: string, init: RequestInit) => {
      if (url.endsWith('/capabilities'))
        return Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalogSha256: indexed,
          capabilities: ['sparse'],
        });
      const pin = new Headers(init.headers).get('x-ddk-catalog-sha256');
      return pin && pin !== indexed
        ? Response.json({ problem: 'missing' }, { status: 409 })
        : Response.json({
            schema_version: 'ddk-search-graph-v2',
            catalog: 'urn:sea',
            tables: [describe('ships', { versionId })],
            rows: [{ dataset: 'ships', key: ['S-2'], title: 'Swift' }],
            more: false,
            unread: false,
          });
    }) as typeof fetch;
    const sea = { ...snapshot('sea', ['ships']), identity: { catalogSha256: now } };
    return ask({ query: 'swift' }, sea as unknown as CatalogSnapshot, { fetcher, asked: [] });
  };
  const same = await found('v1');
  assert.deepEqual(titles(same), ['Swift']);
  assert.equal(same.skippedCatalogs, undefined);
  /* A table that did change is still named. */
  assert.deepEqual((await found('v0')).skippedCatalogs, [
    { catalogId: 'sea', reason: 'ships:older_index' },
  ]);
});

test('a deploy keeps what the search server needs', () => {
  const file = new URL('../../search-server/wrangler.jsonc', import.meta.url);
  const { config, error } = ts.parseConfigFileTextToJson(file.href, readFileSync(file, 'utf8'));
  assert.equal(error, undefined);
  assert.equal(config.compatibility_date, '2026-11-17');
  assert.deepEqual(config.placement, { region: 'aws:us-east-1' });
  assert.deepEqual(config.limits, { cpu_ms: 5000, subrequests: 2000 });
  assert.equal(config.upload_source_maps, true);
  assert.deepEqual(config.cache, { enabled: true, cross_version_cache: true });
  assert.deepEqual(config.exports, {
    default: { type: 'worker', cache: { enabled: false } },
    CachedR2Meta: { type: 'worker', cache: { enabled: true } },
    CachedQuery: { type: 'worker', cache: { enabled: true } },
  });
  assert.equal(config.ai.binding, 'AI');
  assert.ok(config.compatibility_flags.includes('nodejs_compat'));
  // Text, because the Worker reads MANIFEST_TTL_MS only when it is text.
  assert.deepEqual(config.vars, {
    ENABLE_PAGE_CACHE: 'false',
    MANIFEST_TTL_MS: '30000',
    MAX_SUBREQUESTS: '400',
    MAX_FANOUT_SUBREQUESTS: '1200',
    TITLES_SHARD_ENABLED: 'true',
    TITLES_SHARD_COUNT: '16',
    TITLES_SHARD_TIMEOUT_MS: '800',
    QUERY_ENCODER_SPACE: 'champion-bge-4l-h384-e256-int8body-emb4-256d-v1',
    QUERY_ENCODER_DIM: '256',
    ENABLE_AI_RERANK: 'false',
    AI_RERANK_MODEL: '@cf/baai/bge-reranker-base',
    VPACK_CONTAINER_ENABLED: 'false',
    VPACK_CONTAINER_TIMEOUT_MS: '900',
    VERIFY_ETAGS: 'true',
    VERIFY_META_SHA256: 'true',
  });
});

test('subrequest budgets fail closed on misconfiguration and cap single-table vs fanout routes', async () => {
  const dummyBucket = { get: async () => null };
  assert.deepEqual(resolveSubrequestBudgets({ ROW_SEARCH_BUCKET: dummyBucket }), {
    maxSubrequests: 120,
    maxFanoutSubrequests: 250,
  });
  assert.deepEqual(
    resolveSubrequestBudgets({
      ROW_SEARCH_BUCKET: dummyBucket,
      MAX_SUBREQUESTS: '200',
      MAX_FANOUT_SUBREQUESTS: '250',
    }),
    { maxSubrequests: 200, maxFanoutSubrequests: 250 },
  );
  for (const vars of [
    { MAX_SUBREQUESTS: '2001' },
    { MAX_SUBREQUESTS: '0' },
    { MAX_SUBREQUESTS: '120.5' },
    { MAX_FANOUT_SUBREQUESTS: '2001' },
    { MAX_SUBREQUESTS: '150', MAX_FANOUT_SUBREQUESTS: '149' },
    { MAX_FANOUT_SUBREQUESTS: 'abc' },
  ]) {
    assert.throws(() => resolveSubrequestBudgets({ ROW_SEARCH_BUCKET: dummyBucket, ...vars }));
  }

  const manifest = {
    schema_version: 'ddk-search-graph-v2' as const,
    catalog: 'urn:sea',
    capabilities: ['sparse', 'facets', 'graph_paths'],
    planes: {
      search: [describe('ships')],
      graph: {
        index: 'a'.repeat(64),
        nodes: 1,
        edges: 0,
        nodeTables: [],
        edgeTypes: [],
      },
    },
  };
  const worker = searchGraphWorker({
    capabilities: ['sparse', 'facets', 'graph_paths'],
    searchV2: async (_b, _m, req) => ({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:sea',
      tables: [],
      rows: [],
      more: false,
      unread: false,
      subrequests: req.dataset ? 121 : req.query === 'fanout overflow' ? 251 : 200,
    }),
    facets: async () => ({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:sea',
      dataset: 'ships',
      facets: {},
      subrequests: 121,
    }),
    graphPaths: async () => ({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:sea',
      paths: [],
      rangeGets: { total: 121 },
    }),
  });
  const bucket = {
    get: async (key: string) =>
      key === 'sea/current.json' ? { json: async () => manifest } : null,
  };
  const call = (path: string, body: object, extraEnv: Record<string, string> = {}) =>
    worker.fetch(
      new Request(`https://rows.example${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { ROW_SEARCH_BUCKET: bucket, ...extraEnv },
      {},
    );

  // Scoped single-table search, facets, and graph paths exceeding 120 -> 504 interrupted.
  assert.equal((await call('/sea/search', { query: 'swift', dataset: 'ships' })).status, 504);
  assert.equal((await call('/sea/facets', { dataset: 'ships' })).status, 504);
  assert.equal(
    (await call('/sea/graph/paths', { start: { dataset: 'ships', key: ['S-1'] } })).status,
    504,
  );
  // Unscoped multi-table fanout allows 200 (<= 250) and refuses 251 (> 250).
  assert.equal((await call('/sea/search', { query: 'fanout ok' })).status, 200);
  assert.equal((await call('/sea/search', { query: 'fanout overflow' })).status, 504);
  // Out-of-range MAX_SUBREQUESTS fails closed with 503.
  assert.equal(
    (await call('/sea/search', { query: 'fanout ok' }, { MAX_SUBREQUESTS: '2001' })).status,
    503,
  );

  // Non-finite / negative reported counters fail closed (504 on +Infinity, 503 on NaN/-1/-Infinity).
  for (const [reported, expectedStatus] of [
    [Number.POSITIVE_INFINITY, 504],
    [Number.NEGATIVE_INFINITY, 503],
    [Number.NaN, 503],
    [-1, 503],
  ] as const) {
    const badWorker = searchGraphWorker({
      capabilities: ['sparse', 'facets'],
      facets: async () => ({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        dataset: 'ships',
        facets: {},
        subrequests: reported,
      }),
    });
    const res = await badWorker.fetch(
      new Request('https://rows.example/sea/facets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dataset: 'ships' }),
      }),
      { ROW_SEARCH_BUCKET: bucket },
      {},
    );
    assert.equal(res.status, expectedStatus, `expected ${expectedStatus} for ${String(reported)}`);
  }

  // Max across subrequests and rangeGets.total catches understated subrequests.
  const understatedWorker = searchGraphWorker({
    capabilities: ['sparse', 'graph_paths'],
    graphPaths: async () => ({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:sea',
      paths: [],
      subrequests: 2,
      rangeGets: { total: 121 },
    }),
  });
  const underRes = await understatedWorker.fetch(
    new Request('https://rows.example/sea/graph/paths', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ start: { dataset: 'ships', key: ['S-1'] } }),
    }),
    { ROW_SEARCH_BUCKET: bucket },
    {},
  );
  assert.equal(underRes.status, 504);

  // Actual R2 bucket.get() count is enforced even when the engine omits subrequests.
  const chattyWorker = searchGraphWorker({
    capabilities: ['sparse', 'facets'],
    facets: async (b) => {
      for (let i = 0; i < 121; i++) await b.get(`chunk-${i}`);
      return {
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        dataset: 'ships',
        facets: {},
      };
    },
  });
  const chattyRes = await chattyWorker.fetch(
    new Request('https://rows.example/sea/facets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dataset: 'ships' }),
    }),
    { ROW_SEARCH_BUCKET: bucket },
    {},
  );
  assert.equal(chattyRes.status, 504);
});

test('stage.mjs stages external engine and wasm directory with SHA-256 verification', () => {
  const stageScript = new URL('../../search-server/stage.mjs', import.meta.url).pathname;
  const root = mkdtempSync(join(tmpdir(), 'ddk-stage-test-'));
  try {
    const src = join(root, 'src');
    const wasmDir = join(src, 'runtime-pkg');
    const dest = join(root, 'dest');
    mkdirSync(wasmDir, { recursive: true });
    mkdirSync(dest, { recursive: true });

    const entryBytes = 'export const engine = { capabilities: [] };\n';
    const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const entryPath = join(src, 'engine.mjs');
    const wasmPath = join(wasmDir, 'module.wasm');
    writeFileSync(entryPath, entryBytes);
    writeFileSync(wasmPath, wasmBytes);

    const sha = (buf: string | Buffer) => createHash('sha256').update(buf).digest('hex');
    const manifestPath = join(root, 'manifest.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        'engine.mjs': sha(entryBytes),
        '.engine/runtime-pkg/module.wasm': sha(wasmBytes),
      }),
    );

    const stagedOut = execFileSync(
      process.execPath,
      [
        stageScript,
        '--engine-entry',
        entryPath,
        '--wasm-dir',
        wasmDir,
        '--manifest',
        manifestPath,
        '--dest',
        dest,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(JSON.parse(stagedOut).status, 'staged');

    const checkOut = execFileSync(
      process.execPath,
      [stageScript, '--check', '--manifest', manifestPath, '--dest', dest],
      { encoding: 'utf8' },
    );
    assert.equal(JSON.parse(checkOut).status, 'verified');

    // Tampering staged bytes fails --check closed.
    writeFileSync(join(dest, '.engine/runtime-pkg/module.wasm'), Buffer.from([0xff]));
    assert.throws(() =>
      execFileSync(
        process.execPath,
        [stageScript, '--check', '--manifest', manifestPath, '--dest', dest],
        {
          stdio: 'pipe',
        },
      ),
    );

    // Symlink inside runtime dir is refused.
    symlinkSync(entryPath, join(wasmDir, 'escape.mjs'));
    assert.throws(() =>
      execFileSync(
        process.execPath,
        [stageScript, '--engine-entry', entryPath, '--wasm-dir', wasmDir, '--dest', dest],
        { stdio: 'pipe' },
      ),
    );

    // Path traversal in manifest is refused.
    const badManifest = join(root, 'bad-manifest.json');
    writeFileSync(badManifest, JSON.stringify({ '../escape.mjs': sha(entryBytes) }));
    assert.throws(() =>
      execFileSync(
        process.execPath,
        [stageScript, '--check', '--manifest', badManifest, '--dest', dest],
        {
          stdio: 'pipe',
        },
      ),
    );

    // Partial swap failure rolls back both engine.mjs and .engine/ cleanly.
    const prevEntry = '// previous entry\n';
    const prevWasm = Buffer.from([0x01, 0x02, 0x03]);
    writeFileSync(join(dest, 'engine.mjs'), prevEntry);
    mkdirSync(join(dest, '.engine/prev-pkg'), { recursive: true });
    writeFileSync(join(dest, '.engine/prev-pkg/keep.wasm'), prevWasm);
    const cleanWasmDir = join(src, 'runtime-pkg-clean');
    mkdirSync(cleanWasmDir, { recursive: true });
    writeFileSync(join(cleanWasmDir, 'module.wasm'), wasmBytes);
    const hookPath = join(root, 'fail-fourth-rename.mjs');
    writeFileSync(
      hookPath,
      [
        "import fs from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        'const realRename = fs.renameSync;',
        'let count = 0;',
        'fs.renameSync = (from, to) => {',
        '  count += 1;',
        "  if (count === 4) throw new Error('simulated rename failure');",
        '  return realRename(from, to);',
        '};',
        'syncBuiltinESMExports();',
      ].join('\n'),
    );
    assert.throws(() =>
      execFileSync(
        process.execPath,
        [
          '--import',
          hookPath,
          stageScript,
          '--engine-entry',
          entryPath,
          '--wasm-dir',
          cleanWasmDir,
          '--dest',
          dest,
        ],
        { stdio: 'pipe' },
      ),
    );
    assert.equal(readFileSync(join(dest, 'engine.mjs'), 'utf8'), prevEntry);
    assert.deepEqual(readFileSync(join(dest, '.engine/prev-pkg/keep.wasm')), prevWasm);

    // --clean removes staged files.
    const cleanOut = execFileSync(process.execPath, [stageScript, '--clean', '--dest', dest], {
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(cleanOut).status, 'cleaned');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('one public title index resolves named keys against the active snapshots and drops undisclosed cards', async () => {
  const current = (id: string, hidden?: string) => {
    const s = snapshot(id, ['ships'], true, hidden);
    return {
      ...s,
      catalog: {
        ...s.catalog,
        identities: [{ dataset: 'ships', kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
      },
    } as CatalogSnapshot;
  };
  const rank = {
    scoreScale: 'calibrated_v1',
    score: 0.9,
    effectiveScore: 0.9,
    tier: 1,
    plane: 'dense',
    rawScore: 0.81,
    authorityWeight: 1,
  };
  const card = {
    catalog: 'urn:sea',
    dataset: 'ships',
    datasetId: 'urn:ships',
    title: 'Swift',
    pk: { id: 7 },
    key: ['7'],
    date: '2026-01-02',
    link: 'https://ships.example/7',
    snippet: null,
    groupId: 0,
    duplicateCount: 3,
    rank: { ...rank, secret: true },
  };
  const rows = [
    card,
    { ...card, catalog: 'lake', title: 'Ferry', pk: { id: 8 }, key: ['8'] },
    ...[
      { catalog: 'absent' },
      { dataset: 'absent' },
      { catalog: 'coast' },
      { catalog: 'private' },
      { pk: { private: 1 } },
      { pk: { id: 1, extra: 2 } },
      { columns: ['private'] },
      { datasetId: 'urn:wrong' },
      { versionId: 'stale' },
    ].map((fields) => ({ ...card, title: 'hidden', ...fields })),
  ];
  const snapshots = [
    current('sea'),
    current('lake'),
    current('coast', 'name'),
    { ...current('private'), audience: 'local' as const },
  ];
  const reads: string[] = [];
  const calls: string[] = [];
  const publicOnly = snapshots.filter((s) => s.audience === 'public');
  const seenModes: Array<unknown> = [];
  const worker = searchGraphWorker({
    capabilities: ['hybrid'],
    searchV2: async (_bucket, manifest, request) => {
      assert.equal(request.useSuperIndex, true);
      seenModes.push(request.mode);
      assert.equal(manifest.planes.superIndex?.prefix, 'all-titles/' + 'c'.repeat(64));
      return { catalog: 'all-titles', tables: [], rows, more: false, unread: false };
    },
  });
  const bucket = {
    get: async (key: string) => {
      reads.push(key);
      return {
        json: async () => ({
          schemaVersion: 'fs-all-titles-superindex-v1',
          releaseDigest: 'c'.repeat(64),
          audienceScope: 'public',
          planes: { superIndex: { audienceScope: 'public' } },
        }),
      };
    },
  };
  const fetcher: typeof fetch = async (url, init) => {
    calls.push(String(url));
    return worker.fetch(new Request(url, init), { ROW_SEARCH_BUCKET: bucket }, {});
  };
  for (const [explicit, selected] of [
    [true, snapshots],
    [undefined, publicOnly],
  ] as const) {
    const engine = new RowSearch(
      none,
      undefined,
      fetcher,
      'https://index.example',
      undefined,
      explicit ? undefined : 'https://titles.example/all-titles',
    );
    const result = await engine.searchAll(
      { query: 'ship', catalogIds: 'all', useSuperIndex: explicit },
      { snapshots: selected },
    );
    assert.equal(result.degraded, true);
    const hits = result.results as Answer['results'];
    assert.deepEqual(
      hits.map((h) => [h.locator.catalogId, h.title]),
      [
        ['sea', 'Swift'],
        ['lake', 'Ferry'],
      ],
    );
    assert.deepEqual(hits[0], {
      title: 'Swift',
      publication_date: card.date,
      source_url: card.link,
      rank,
      groupId: 0,
      duplicateCount: 3,
      locator: {
        catalogId: 'sea',
        catalogTitle: 'SEA',
        dataset: 'ships',
        datasetId: 'urn:ships',
        versionId: 'v1',
        primaryKey: { id: 7 },
      },
    });
  }
  assert.deepEqual(calls, [
    'https://index.example/all-titles/search',
    'https://titles.example/all-titles/search',
  ]);
  assert.deepEqual(seenModes, ['hybrid', 'hybrid']);
  assert.ok(reads.length && reads.every((k) => k === 'all-titles/current.json'));
});

test('fs-zta5: mixed [public, local] implicit super-index falls through to fanout and aligns capabilities.search pre-skipping', async () => {
  const pub = snapshot('sea');
  const loc = { ...snapshot('private'), audience: 'local' as const };
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('/capabilities')) {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: String(url).includes('/private/') ? 'urn:private' : 'urn:sea',
        capabilities: ['sparse'],
      });
    }
    if (String(url).includes('/private/search')) {
      return Response.json({
        catalog: 'urn:private',
        tables: [
          {
            dataset: 'ships',
            datasetId: 'urn:ships',
            versionId: 'v1',
            key: ['id'],
            title: 'name',
            text: ['name'],
          },
        ],
        rows: [{ dataset: 'ships', title: 'Local Boat', key: ['9'] }],
      });
    }
    return Response.json({
      catalog: 'urn:sea',
      tables: [
        {
          dataset: 'ships',
          datasetId: 'urn:ships',
          versionId: 'v1',
          key: ['id'],
          title: 'name',
          text: ['name'],
        },
      ],
      rows: [{ dataset: 'ships', title: 'Public Boat', key: ['1'] }],
    });
  };
  const engine = new RowSearch(
    none,
    undefined,
    fetcher,
    'https://index.example',
    undefined,
    'https://titles.example/all-titles',
  );
  const result = await engine.searchAll(
    { query: 'boat', catalogIds: 'all' },
    { snapshots: [pub, loc] },
  );
  assert.equal(
    calls.some((u) => u.includes('/all-titles/')),
    false,
  );
  assert.equal(
    calls.some((u) => u.includes('/private/search')),
    true,
  );
  assert.equal(
    calls.some((u) => u.includes('/sea/search')),
    true,
  );
  assert.deepEqual((result.results as Answer['results']).map((r) => r.locator.catalogId).sort(), [
    'private',
    'sea',
  ]);

  // cross-catalog capabilities.search === false parity with DDK_SUPER_INDEX_URL
  const makeService = (
    entries: Record<string, typeof pub>,
    searchable: Record<string, boolean>,
  ) => ({
    list: async () => ({
      catalogs: Object.values(entries).map((snap) => ({
        id: snap.id,
        audience: snap.audience,
        capabilities: { search: searchable[snap.id] ?? true },
      })),
      unavailable: [],
    }),
    snapshot: async (id: string) => entries[id]!,
    companion: async () => new Uint8Array(),
    read: async () => ({}),
    query: async () => ({}),
    sql: async () => ({}),
    evidence: async () => ({}),
    impact: async () => ({}),
  });
  const unindexedPub = snapshot('harbor');
  const pubService = makeService({ sea: pub, harbor: unindexedPub }, { sea: true, harbor: false });
  const withoutSuper = await loadCrossCatalogSnapshots(pubService, 'all', undefined, {});
  assert.deepEqual(
    withoutSuper.snapshots.map((s) => s.id),
    ['sea'],
  );
  assert.deepEqual(withoutSuper.preSkipped, [
    { catalogId: 'harbor', reason: 'search_not_indexed' },
  ]);

  const withSuperPubOnly = await loadCrossCatalogSnapshots(
    pubService,
    'all',
    undefined,
    {},
    { superIndexEnabled: true },
  );
  assert.deepEqual(withSuperPubOnly.snapshots.map((s) => s.id).sort(), ['harbor', 'sea']);
  assert.deepEqual(withSuperPubOnly.preSkipped, []);

  const mixedService = makeService(
    { sea: pub, harbor: unindexedPub, private: loc },
    { sea: true, harbor: false, private: true },
  );
  const withSuperMixed = await loadCrossCatalogSnapshots(
    mixedService,
    'all',
    undefined,
    {},
    { superIndexEnabled: true },
  );
  assert.deepEqual(withSuperMixed.snapshots.map((s) => s.id).sort(), ['private', 'sea']);
  assert.deepEqual(withSuperMixed.preSkipped, [
    { catalogId: 'harbor', reason: 'search_not_indexed' },
  ]);
});

test('searchSuperIndex defaults mode to hybrid and honors explicit sparse, literal, and identifier modes', async () => {
  const pub = snapshot('sea');
  const modes: Array<unknown> = [];
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(String(url), 'https://titles.example/all-titles/search');
    const body = JSON.parse(String(init?.body));
    modes.push(body.mode);
    return Response.json({
      catalog: 'all-titles',
      tables: [],
      rows: [],
      more: false,
      unread: false,
    });
  };
  const engine = new RowSearch(
    none,
    undefined,
    fetcher,
    'https://index.example',
    undefined,
    'https://titles.example/all-titles',
  );
  await engine.searchAll({ query: 'ship', catalogIds: 'all' }, { snapshots: [pub] });
  await engine.searchAll(
    { query: 'ship', useSuperIndex: true, searchMode: 'interpreted' },
    { snapshots: [pub] },
  );
  await engine.searchAll(
    { query: 'ship', useSuperIndex: true, mode: 'sparse' },
    { snapshots: [pub] },
  );
  await engine.searchAll(
    { query: 'ship', useSuperIndex: true, searchMode: 'literal' },
    { snapshots: [pub] },
  );
  await engine.searchAll(
    { query: 'ship', useSuperIndex: true, searchMode: 'identifier' },
    { snapshots: [pub] },
  );
  assert.deepEqual(modes, ['hybrid', 'hybrid', 'sparse', 'sparse', 'sparse']);
  for (const badMode of ['dense', null, '']) {
    await assert.rejects(
      engine.searchAll(
        { query: 'ship', useSuperIndex: true, mode: badMode as never },
        { snapshots: [pub] },
      ),
      { code: 'invalid_search_request', status: 400 },
    );
  }
  assert.equal(modes.length, 5);
});

test('the title router can verify a routing snapshot without fetching rows or full snapshots', async () => {
  const route = {
    id: 'sea',
    title: 'Sea',
    audience: 'public' as const,
    identity: { catalogSha256: 'a'.repeat(64), lockSha256: 'b'.repeat(64) },
    rowSearchUrl: 'https://index.example/sea',
    catalog: {
      id: 'urn:sea',
      datasets: [
        {
          alias: 'ports',
          id: 'urn:ports',
          versionId: 'v1',
          keyColumns: ['zone', 'id'],
          disclosedColumns: ['id', 'name', 'zone'],
          withheldColumns: ['note'],
          disclosure: 'partial' as const,
        },
      ],
    },
    fullSnapshot: async (): Promise<CatalogSnapshot> => assert.fail('unexpected hydration'),
  };
  for (const identifiers of [[], ['note']]) {
    const engine = new RowSearch(
      none,
      undefined,
      async () =>
        Response.json({
          tables: [describe('ports', { text: [], key: ['zone', 'id'], identifiers })],
          rows: [
            {
              catalog: 'sea',
              dataset: 'ports',
              title: 'Port',
              pk: { id: 1, zone: 'west' },
              key: ['1', 'west'],
            },
          ],
        }),
      'https://index.example',
    );
    const result = await engine.searchAll(
      { query: 'port', useSuperIndex: true },
      { snapshots: [route] },
    );
    const hits = result.results as Answer['results'];
    if (identifiers.length) assert.deepEqual(hits, []);
    else assert.deepEqual(hits[0]?.locator.primaryKey, { zone: 'west', id: 1 });
  }
});

test('partial title hits share one pinned catalog read and require a disclosed mapping', async () => {
  const dataset = 'lobbying-filings';
  const identity = { catalogSha256: 'a'.repeat(64), lockSha256: 'b'.repeat(64) };
  const rowSearchUrl = 'https://rows.example/sea';
  const rows = [1, 2].map((id) => ({ catalog: 'sea', dataset, title: 'Filing', pk: { id } }));
  const engine = new RowSearch(
    none,
    undefined,
    async () => Response.json({ rows }),
    'https://rows.example',
  );
  for (const scenario of [
    'catalog',
    'federation',
    'withheld-title',
    'withheld-text',
    'missing',
    'stale',
    'offline',
  ]) {
    const full = snapshot('sea', [dataset], true, 'note');
    full.identity = { ...identity, reportSha256: 'c'.repeat(64) };
    const tables = [
      {
        dataset,
        title: scenario === 'withheld-title' ? 'note' : 'name',
        ...(scenario === 'withheld-text' ? { text: ['note'] } : {}),
      },
    ];
    if (scenario === 'federation') full.rowSearchTables = tables;
    else if (scenario !== 'missing')
      full.catalog.extensions = {
        ...full.catalog.extensions,
        [CATALOG_INDEX_OFFERS_EXT]: { rowSearch: { url: rowSearchUrl, tables } },
      };
    if (scenario === 'stale') full.identity.lockSha256 = 'd'.repeat(64);
    let reads = 0;
    const route = {
      id: 'sea',
      title: 'Sea',
      audience: 'public' as const,
      rowSearchUrl,
      identity,
      catalog: {
        id: 'urn:sea',
        datasets: [
          {
            alias: dataset,
            id: 'urn:' + dataset,
            versionId: 'v1',
            keyColumns: ['id'],
            disclosedColumns: ['id', 'name'],
            withheldColumns: ['note'],
            disclosure: 'partial' as const,
          },
        ],
      },
      async fullSnapshot() {
        reads++;
        if (scenario === 'offline') throw new Error('unavailable');
        return full;
      },
    };
    const answer = await engine.searchAll(
      { query: 'filing', useSuperIndex: true },
      { snapshots: [route] },
    );
    assert.equal(reads, 1);
    const allowed = scenario === 'catalog' || scenario === 'federation';
    assert.ok(Array.isArray(answer.results));
    assert.equal(answer.results.length, allowed ? 2 : 0, scenario);
    assert.equal(answer.degraded, allowed ? undefined : true, scenario);
  }
});

test('a private binding supplies a pinned title mapping without disclosing index files', async () => {
  const full = snapshot('sea', ['ships'], true, 'note');
  const pin = 'a'.repeat(64);
  full.identity = { catalogSha256: pin, lockSha256: 'b'.repeat(64), reportSha256: 'c'.repeat(64) };
  full.catalog.identities = [
    { dataset: 'ships', kind: 'key', fields: [{ path: [{ field: 'id' }] }] },
  ] as typeof full.catalog.identities;
  const rows = [1, 2].map((id) => ({
    catalog: 'sea',
    dataset: 'ships',
    title: 'Swift',
    key: [id],
  }));
  for (const scenario of ['valid', 'withheld', 'wrong-pin', 'wrong-version', 'live']) {
    const worker = searchGraphWorker({ search: async () => [] });
    let reads = 0;
    const bucket = {
      get: async () => ({
        json: async () => ({
          schema_version: 'ddk-search-graph-v2',
          catalog: 'urn:sea',
          catalogSha256: scenario === 'wrong-pin' ? 'd'.repeat(64) : pin,
          planes: {
            search: [
              describe('ships', {
                text: [],
                title: scenario === 'withheld' ? 'note' : 'name',
                versionId: scenario === 'wrong-version' ? 'v2' : 'v1',
                live: scenario === 'live',
              }),
            ],
          },
        }),
      }),
    };
    const service = {
      async fetch(url: string, init?: RequestInit) {
        if (url.endsWith('/all-titles/search')) return Response.json({ rows });
        reads++;
        assert.equal(url, 'https://rows.example/sea/capabilities?tables=titles');
        assert.equal(new Headers(init?.headers).get('x-ddk-catalog-sha256'), pin);
        const reply = await worker.fetch(new Request(url, init), { ROW_SEARCH_BUCKET: bucket }, {});
        assert.doesNotMatch(await reply.clone().text(), /ships-index/);
        return reply;
      },
    };
    const result = await new RowSearch(none, service).searchAll(
      { query: 'swift', useSuperIndex: true },
      { snapshots: [full] },
    );
    assert.equal(reads, 1);
    assert.ok(Array.isArray(result.results));
    assert.equal(result.results.length, scenario === 'valid' ? 2 : 0, scenario);
    assert.equal(result.degraded, scenario === 'valid' ? undefined : true);
  }
});

test('explicit title requests use the bound prefix or one common origin and never guess between hosts', async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url) => {
    calls.push(new URL(String(url)).pathname);
    return Response.json({ tables: [], rows: [] });
  };
  const direct = new RowSearch(none, undefined, fetcher);
  const bound = new RowSearch(none, { fetch: fetcher }, async () => assert.fail('unexpected HTTP'));
  const snapshots = [snapshot('sea'), snapshot('river')];
  const query = { query: 'boat', useSuperIndex: true };
  await direct.searchAll(query, { snapshots });
  snapshots[1]!.rowSearchUrl = 'https://other.example/river';
  await assert.rejects(direct.searchAll(query, { snapshots }), { code: 'search_not_supported' });
  await bound.searchAll(query, { snapshots });
  assert.deepEqual(calls, ['/all-titles/search', '/all-titles/search']);
});

test('code queries returning exactKeys-only tables in answer.tables succeed and enforce payloadFields disclosure', async () => {
  const catalog = snapshot('sea', ['ships', 'sam-entities'], true, 'note');
  const exactTable = (overrides: Record<string, unknown> = {}) => ({
    dataset: 'sam-entities',
    datasetId: 'urn:sam-entities',
    versionId: 'v1',
    key: ['id'],
    lookupIndexes: [
      { name: 'by_id', fields: ['id'], keyEncoding: 'raw', cardinality: 'one-to-one' },
    ],
    payloadFields: ['id', 'name'],
    index: 'sam-exact-index',
    rows: 10,
    ...overrides,
  });
  const searchWith = (
    overrides: Record<string, unknown> = {},
    rowExtra: Record<string, unknown> = {},
  ) =>
    new RowSearch(none, undefined, async (url) => {
      if (String(url).includes('/capabilities')) {
        return Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: 'urn:sea',
          capabilities: ['sparse', 'exact_resolve'],
        });
      }
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        tables: [describe('ships'), exactTable(overrides)],
        rows: [
          {
            dataset: 'sam-entities',
            key: ['CMS-2442-F'],
            title: 'CMS Entity',
            score: 1,
            ...rowExtra,
          },
        ],
        more: false,
        unread: false,
      });
    }).search({ catalogId: 'sea', query: 'CMS-2442-F', limit: 5 }, { snapshot: catalog });

  const allowed = await searchWith(
    { payloadFields: ['id', 'name'] },
    { facets: { name: 'secret-facet' } },
  );
  const allowedHits = allowed.results as Answer['results'];
  assert.equal(allowedHits.length, 1);
  assert.equal(allowedHits[0]?.title, 'CMS Entity');
  assert.equal((allowedHits[0] as Record<string, unknown>)?.facets, undefined);

  // Negative controls: withheld payloadFields, omitted payloadFields, withheld status/successor/lookupIndexes fail closed.
  for (const bad of [
    { payloadFields: ['id', 'note'] },
    { payloadFields: undefined },
    { statusField: 'note' },
    { successorField: 'note' },
    {
      lookupIndexes: [
        { name: 'by_note', fields: ['note'], keyEncoding: 'raw', cardinality: 'one-to-one' },
      ],
    },
  ]) {
    const withheld = await searchWith(bad);
    assert.equal((withheld.results as Answer['results']).length, 0, JSON.stringify(bad));
  }
});

test('implicit super-index falls back to per-catalog fanout on outage and skips non-public snapshots', async () => {
  const seen: string[] = [];
  const fetcher: typeof fetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    seen.push(pathname);
    if (pathname === '/all-titles/search') {
      return new Response(JSON.stringify({ problem: 'broken' }), { status: 503 });
    }
    if (pathname.endsWith('/capabilities')) {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        capabilities: ['sparse'],
      });
    }
    return Response.json({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:sea',
      tables: [describe('ships')],
      rows: [{ dataset: 'ships', key: ['s-1'], title: 'Fallback Ship', score: 0.9 }],
      more: false,
      unread: false,
    });
  };
  const pub = snapshot('sea');
  const engine = new RowSearch(
    none,
    undefined,
    fetcher,
    undefined,
    undefined,
    'https://index.example/all-titles',
  );

  const recovered = await engine.searchAll(
    { catalogIds: 'all', query: 'ship', limit: 5, page: 1 },
    { snapshots: [pub] },
  );
  assert.equal((recovered.results as Answer['results'])[0]?.title, 'Fallback Ship');
  assert.ok(seen.includes('/all-titles/search') && seen.includes('/sea/search'));

  // Explicit useSuperIndex: true still fails closed on super-index outage.
  await assert.rejects(
    engine.searchAll(
      { catalogIds: 'all', query: 'ship', limit: 5, page: 1, useSuperIndex: true },
      { snapshots: [pub] },
    ),
    { code: 'search_unavailable' },
  );

  // Local-audience snapshot never routes implicitly through the public super-index.
  seen.length = 0;
  const localSnap = { ...snapshot('sea'), audience: 'local' as const };
  const localRes = await engine.searchAll(
    { catalogIds: 'all', query: 'ship', limit: 5, page: 1 },
    { snapshots: [localSnap] },
  );
  assert.equal((localRes.results as Answer['results'])[0]?.title, 'Fallback Ship');
  assert.ok(!seen.includes('/all-titles/search'));
});

test('ddk-yp0g: excludeFromSuperIndex omits table from all-titles while keeping catalog-scoped search', async () => {
  const snap = snapshot('sea', ['public-docs', 'campaign-filings']);
  snap.catalog.identities = ['public-docs', 'campaign-filings'].map((dataset) => ({
    dataset,
    kind: 'key',
    fields: [{ path: [{ field: 'id' }] }],
  })) as typeof snap.catalog.identities;
  snap.catalog.extensions = {
    ...snap.catalog.extensions,
    [CATALOG_INDEX_OFFERS_EXT]: {
      rowSearch: {
        url: 'https://index.example/sea',
        tables: [
          { dataset: 'public-docs', title: 'name', text: ['name'] },
          {
            dataset: 'campaign-filings',
            title: 'name',
            text: ['name'],
            excludeFromSuperIndex: true,
          },
        ],
      },
    },
  };
  const fetcher: typeof fetch = async (url) => {
    if (String(url).endsWith('/all-titles/search')) {
      return Response.json({
        catalog: 'all-titles',
        tables: [
          describe('public-docs', { catalog: 'sea', text: ['name'] } as Partial<RowTable>),
          describe('campaign-filings', {
            catalog: 'sea',
            text: ['name'],
            excludeFromSuperIndex: true,
          } as Partial<RowTable>),
        ],
        rows: [
          { catalog: 'sea', dataset: 'public-docs', key: [1], title: 'Allowed Doc' },
          { catalog: 'sea', dataset: 'campaign-filings', key: [2], title: 'Excluded Campaign' },
        ],
      });
    }
    if (String(url).endsWith('/capabilities')) {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        capabilities: ['sparse'],
      });
    }
    return Response.json({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:sea',
      tables: [
        describe('public-docs', { text: ['name'] }),
        describe('campaign-filings', {
          text: ['name'],
          excludeFromSuperIndex: true,
        } as Partial<RowTable>),
      ],
      rows: [
        { dataset: 'public-docs', key: [1], title: 'Allowed Doc' },
        { dataset: 'campaign-filings', key: [2], title: 'Excluded Campaign' },
      ],
      more: false,
      unread: false,
    });
  };
  const engine = new RowSearch(
    none,
    undefined,
    fetcher,
    'https://index.example',
    undefined,
    'https://titles.example/all-titles',
  );
  const superOut = await engine.searchAll(
    { query: 'doc', useSuperIndex: true },
    { snapshots: [snap] },
  );
  assert.deepEqual(
    (superOut.results as Array<{ title: string }>).map((r) => r.title),
    ['Allowed Doc'],
  );
  assert.equal(superOut.degraded, true);

  const localOut = await engine.search({ query: 'doc' }, { snapshot: snap });
  assert.deepEqual(
    (localOut.results as Array<{ title: string }>).map((r) => r.title),
    ['Allowed Doc', 'Excluded Campaign'],
  );
});

test('ddk-yp0g: visibility_rank == 0 enforced fail-closed across rowSearch, all-titles, exactKey, facets, and related', async () => {
  const snap = snapshot('sea', ['entities']);
  snap.catalog.identities = [
    { dataset: 'entities', kind: 'key', fields: [{ path: [{ field: 'id' }] }] },
  ] as typeof snap.catalog.identities;
  snap.definitions = {
    entities: {
      properties: ['id', 'name', 'note', 'visibility_rank'].map((name) => ({
        name,
        logicalType: name === 'visibility_rank' ? 'integer' : 'string',
      })),
    },
  } as unknown as typeof snap.definitions;
  snap.catalog.extensions = {
    [ASSEMBLY]: {
      disclosedDefinitionPaths: {
        entities: ['id', 'name', 'note', 'visibility_rank'].map((field) => [{ field }]),
      },
    },
    [CATALOG_INDEX_OFFERS_EXT]: {
      rowSearch: {
        url: 'https://index.example/sea',
        tables: [
          {
            dataset: 'entities',
            title: 'name',
            text: ['name'],
            metadataFields: ['visibility_rank'],
            suggestFilters: { visibility_rank: ['0'] },
          },
        ],
      },
    },
  };
  const seenFacetFilters: unknown[] = [];
  const seenSearchFilters: unknown[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    const s = String(url);
    if (s.endsWith('/capabilities')) {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        capabilities: ['sparse', 'facets', 'exact_resolve', 'graph_neighbors'],
      });
    }
    if (s.endsWith('/facets')) {
      seenFacetFilters.push(JSON.parse(String(init?.body)).filters);
      return Response.json({
        catalog: 'urn:sea',
        dataset: 'entities',
        facets: { visibility_rank: [{ value: '0', count: 1 }] },
      });
    }
    if (s.endsWith('/all-titles/search')) {
      return Response.json({
        catalog: 'all-titles',
        tables: [
          describe('entities', {
            catalog: 'sea',
            text: ['name'],
            metadataFields: ['visibility_rank'],
            suggestFilters: { visibility_rank: ['0'] },
          } as Partial<RowTable>),
        ],
        rows: [
          {
            catalog: 'sea',
            dataset: 'entities',
            key: [1],
            title: 'Public Entity',
            metadata: { visibility_rank: 0 },
          },
          {
            catalog: 'sea',
            dataset: 'entities',
            key: [2],
            title: 'Hidden Entity',
            metadata: { visibility_rank: 1 },
          },
          { catalog: 'sea', dataset: 'entities', key: [3], title: 'Unstamped Entity' },
        ],
      });
    }
    if (s.endsWith('/graph/neighbors')) {
      return Response.json({
        catalog: 'urn:sea',
        neighbors: [
          {
            edgeId: 'urn:rel:a',
            direction: 'out',
            target: {
              dataset: 'entities',
              key: [10],
              label: 'Public Neighbor',
              metadata: { visibility_rank: 0 },
            },
          },
          {
            edgeId: 'urn:rel:a',
            direction: 'out',
            target: {
              dataset: 'entities',
              key: [11],
              label: 'Hidden Neighbor',
              metadata: { visibility_rank: 1 },
            },
          },
          {
            edgeId: 'urn:rel:a',
            direction: 'out',
            target: {
              dataset: 'entities',
              key: [12],
              label: 'Unstamped Guarded Neighbor',
            },
          },
          {
            edgeId: 'urn:rel:ext',
            direction: 'out',
            target: {
              dataset: 'ext-entities',
              key: [13],
              external: true,
              externalCatalog: 'peer-cat',
              metadata: { visibility_rank: 1 },
            },
          },
        ],
      });
    }
    seenSearchFilters.push(JSON.parse(String(init?.body)).filters);
    return Response.json({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:sea',
      tables: [
        describe('entities', {
          text: ['name'],
          metadataFields: ['visibility_rank'],
          suggestFilters: { visibility_rank: ['0'] },
        } as Partial<RowTable>),
      ],
      rows: [
        { dataset: 'entities', key: [1], title: 'Public Row', metadata: { visibility_rank: 0 } },
        { dataset: 'entities', key: [2], title: 'Hidden Row', metadata: { visibility_rank: 1 } },
        { dataset: 'entities', key: [3], title: 'Missing Rank Row' },
      ],
      more: false,
      unread: false,
    });
  };
  const engine = new RowSearch(
    none,
    undefined,
    fetcher,
    'https://index.example',
    undefined,
    'https://titles.example/all-titles',
  );

  // Single-catalog rowSearch injects visibility_rank=['0'], post-filters non-zero/missing rows,
  // and keeps verified visibility_rank == 0 graph neighbors while dropping hidden/unstamped/external-hidden ones.
  const single = await engine.search(
    { query: 'public entity', dataset: 'entities' },
    { snapshot: snap },
  );
  assert.deepEqual(seenSearchFilters[0], { visibility_rank: ['0'] });
  assert.deepEqual(
    (single.results as Array<{ title: string }>).map((r) => r.title),
    ['Public Row'],
  );
  assert.deepEqual(
    (
      single.related as Array<{ locator: { primaryKey: Record<string, unknown> } }> | undefined
    )?.map((r) => r.locator.primaryKey),
    [{ id: 10 }],
  );

  // Calling with visibility_rank=['1'] fails closed with 403 disclosure_refused even on an unguarded snapshot.
  await assert.rejects(
    engine.search(
      { query: 'public', dataset: 'entities', filters: { visibility_rank: ['1'] } },
      { snapshot: snap },
    ),
    { code: 'disclosure_refused', status: 403 },
  );
  const unguardedSnap = snapshot('plain', ['ships']);
  await assert.rejects(
    engine.search(
      { query: 'swift', dataset: 'ships', filters: { visibility_rank: ['1'] } },
      { snapshot: unguardedSnap },
    ),
    { code: 'disclosure_refused', status: 403 },
  );

  // Facets injects visibility_rank=['0'] and rejects non-zero filter.
  await engine.facets({ dataset: 'entities', query: 'public' }, { snapshot: snap });
  assert.deepEqual(seenFacetFilters[0], { visibility_rank: ['0'] });
  await assert.rejects(
    engine.facets(
      { dataset: 'entities', query: 'public', filters: { visibility_rank: ['1'] } },
      { snapshot: snap },
    ),
    { code: 'disclosure_refused', status: 403 },
  );

  // all-titles super-index drops visibility_rank != 0 and unstamped rows.
  const superOut = await engine.searchAll(
    { query: 'public', useSuperIndex: true },
    { snapshots: [snap] },
  );
  assert.deepEqual(
    (superOut.results as Array<{ title: string }>).map((r) => r.title),
    ['Public Entity'],
  );
  assert.equal(superOut.degraded, true);

  // exactKey rows returning visibility_rank != 0 or missing rank also fail closed.
  const exactEngine = new RowSearch(
    none,
    undefined,
    async (url) => {
      if (String(url).endsWith('/capabilities')) {
        return Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: 'urn:sea',
          capabilities: ['sparse', 'exact_resolve'],
        });
      }
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        tables: [
          {
            dataset: 'entities',
            datasetId: 'urn:entities',
            versionId: 'v1',
            key: ['id'],
            lookupIndexes: [
              { name: 'by_id', fields: ['id'], keyEncoding: 'raw', cardinality: 'one-to-one' },
            ],
            payloadFields: ['id', 'name', 'visibility_rank'],
            suggestFilters: { visibility_rank: ['0'] },
            index: 'entities-exact',
            rows: 3,
          },
        ],
        rows: [
          {
            dataset: 'entities',
            key: ['e0'],
            title: 'Exact Public',
            metadata: { visibility_rank: 0 },
          },
          {
            dataset: 'entities',
            key: ['e1'],
            title: 'Exact Hidden',
            metadata: { visibility_rank: 1 },
          },
          { dataset: 'entities', key: ['e2'], title: 'Exact Unstamped' },
        ],
        more: false,
        unread: false,
      });
    },
    'https://index.example',
  );
  const exactOut = await exactEngine.search(
    { query: 'e0', dataset: 'entities' },
    { snapshot: snap },
  );
  assert.deepEqual(
    (exactOut.results as Array<{ title: string }>).map((r) => r.title),
    ['Exact Public'],
  );

  // When every neighbor is filtered out by visibility_rank == 0, `related` is omitted cleanly.
  const hiddenOnlyEngine = new RowSearch(
    none,
    undefined,
    async (url) => {
      const s = String(url);
      if (s.endsWith('/capabilities')) {
        return Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: 'urn:sea',
          capabilities: ['sparse', 'facets', 'graph_neighbors'],
        });
      }
      if (s.endsWith('/graph/neighbors')) {
        return Response.json({
          catalog: 'urn:sea',
          neighbors: [
            {
              edgeId: 'urn:rel:a',
              direction: 'out',
              target: { dataset: 'entities', key: [99], metadata: { visibility_rank: 1 } },
            },
          ],
        });
      }
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        tables: [
          describe('entities', {
            text: ['name'],
            metadataFields: ['visibility_rank'],
            suggestFilters: { visibility_rank: ['0'] },
          } as Partial<RowTable>),
        ],
        rows: [
          { dataset: 'entities', key: [1], title: 'Public Row', metadata: { visibility_rank: 0 } },
        ],
        more: false,
        unread: false,
      });
    },
    'https://index.example',
  );
  const noRelatedOut = await hiddenOnlyEngine.search(
    { query: 'public entity', dataset: 'entities' },
    { snapshot: snap },
  );
  assert.equal('related' in noRelatedOut, false);
});

test('ddk-yp0g P0-1: wholly disclosed RoutingSnapshot enforces excludeFromSuperIndex and visibility_rank == 0', async () => {
  const identity = { catalogSha256: 'a'.repeat(64), lockSha256: 'b'.repeat(64) };
  const full = snapshot('sea', ['campaign-filings', 'entities']);
  full.identity = { ...identity, reportSha256: 'c'.repeat(64) };
  full.definitions = {
    'campaign-filings': {
      properties: ['id', 'name', 'note'].map((name) => ({ name, logicalType: 'string' })),
    },
    entities: {
      properties: ['id', 'name', 'note', 'visibility_rank'].map((name) => ({
        name,
        logicalType: name === 'visibility_rank' ? 'integer' : 'string',
      })),
    },
  } as unknown as typeof full.definitions;
  full.catalog.extensions = {
    [ASSEMBLY]: {
      disclosedDefinitionPaths: {
        'campaign-filings': ['id', 'name', 'note'].map((field) => [{ field }]),
        entities: ['id', 'name', 'note', 'visibility_rank'].map((field) => [{ field }]),
      },
    },
    [CATALOG_INDEX_OFFERS_EXT]: {
      rowSearch: {
        url: 'https://index.example/sea',
        tables: [
          {
            dataset: 'campaign-filings',
            title: 'name',
            text: ['name'],
            excludeFromSuperIndex: true,
          },
          {
            dataset: 'entities',
            title: 'name',
            text: ['name'],
            metadataFields: ['visibility_rank'],
            suggestFilters: { visibility_rank: ['0'] },
          },
        ],
      },
    },
  };
  let hydrations = 0;
  const route = {
    id: 'sea',
    title: 'SEA',
    audience: 'public' as const,
    rowSearchUrl: 'https://index.example/sea',
    identity,
    catalog: {
      id: 'urn:sea',
      datasets: [
        {
          alias: 'campaign-filings',
          id: 'urn:campaign-filings',
          versionId: 'v1',
          keyColumns: ['id'],
          disclosedColumns: ['id', 'name', 'note'],
          withheldColumns: [],
          disclosure: 'disclosed' as const,
        },
        {
          alias: 'entities',
          id: 'urn:entities',
          versionId: 'v1',
          keyColumns: ['id'],
          disclosedColumns: ['id', 'name', 'note', 'visibility_rank'],
          withheldColumns: [],
          disclosure: 'disclosed' as const,
        },
      ],
    },
    async fullSnapshot() {
      hydrations++;
      return full;
    },
  };
  const engine = new RowSearch(
    none,
    undefined,
    async () =>
      Response.json({
        catalog: 'all-titles',
        tables: [],
        rows: [
          { catalog: 'sea', dataset: 'campaign-filings', pk: { id: 'c1' }, title: 'Excluded' },
          {
            catalog: 'sea',
            dataset: 'entities',
            pk: { id: 'e0' },
            title: 'Public Entity',
            metadata: { visibility_rank: 0 },
          },
          {
            catalog: 'sea',
            dataset: 'entities',
            pk: { id: 'e1' },
            title: 'Hidden Entity',
            metadata: { visibility_rank: 1 },
          },
          { catalog: 'sea', dataset: 'entities', pk: { id: 'e2' }, title: 'Unstamped Entity' },
        ],
      }),
    'https://index.example',
    undefined,
    'https://titles.example/all-titles',
  );
  const out = await engine.searchAll(
    { query: 'entity', useSuperIndex: true },
    { snapshots: [route] },
  );
  assert.equal(hydrations, 1);
  assert.deepEqual(
    (out.results as Array<{ title: string }>).map((r) => r.title),
    ['Public Entity'],
  );
  assert.equal(out.degraded, true);
});

test('ddk-6h6j: searchAll propagates tableNotices separately from skippedCatalogs', async () => {
  const pub = snapshot('sea');
  const fetcher: typeof fetch = async (url) => {
    if (String(url).endsWith('/capabilities')) {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        capabilities: ['sparse'],
      });
    }
    return Response.json({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:sea',
      tables: [describe('ships', { long: 3 })],
      rows: [{ dataset: 'ships', key: [1], title: 'Long Ship' }],
      more: false,
      unread: false,
    });
  };
  const engine = new RowSearch(none, undefined, fetcher, 'https://index.example');
  const out = await engine.searchAll({ query: 'long', catalogIds: ['sea'] }, { snapshots: [pub] });
  assert.equal(out.skippedCatalogs, undefined);
  assert.deepEqual(out.tableNotices, [{ catalogId: 'sea', reason: 'ships:long_rows' }]);
});

test('fs-43ba: H6 card fields pass through disclosed public rows, keep dates distinct, support snippet fallback, and fail closed on invalid/partial rows', async () => {
  const baseWhole = snapshot('sea', ['rules'], true);
  const wholeCols = ['id', 'name', 'note', 'date', 'link'];
  const wholeSnap = {
    ...baseWhole,
    definitions: {
      rules: { properties: wholeCols.map((name) => ({ name, logicalType: 'string' })) },
    },
    catalog: {
      ...baseWhole.catalog,
      extensions: {
        [ASSEMBLY]: {
          disclosedDefinitionPaths: {
            rules: wholeCols.map((field) => [{ field }]),
          },
        },
      },
      identities: [{ dataset: 'rules', kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
    },
  } as unknown as CatalogSnapshot;
  const partialSnap = {
    ...snapshot('partial-cat', ['rules'], true, 'secret'),
    catalog: {
      ...snapshot('partial-cat', ['rules'], true, 'secret').catalog,
      identities: [{ dataset: 'rules', kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
    },
  } as unknown as CatalogSnapshot;
  const partialTable = describe('rules', {
    text: ['name'],
    date: undefined,
    link: undefined,
  });

  const superRows = [
    // Valid H6 published rule with distinct updatedAt & asOfDate.
    {
      catalog: 'sea',
      dataset: 'rules',
      datasetId: 'urn:rules',
      title: 'Medicare SNF Payment Rule FY 2026',
      pk: { id: 1 },
      date: '2025-08-01',
      updatedAt: '2026-01-10',
      asOfDate: '2025-07-01',
      dateKind: 'published',
      stage: 'Final Rule',
      agency: 'CMS',
      excerpt: 'Updates Medicare skilled nursing facility prospective payment rates for FY 2026.',
      link: 'https://www.federalregister.gov/d/2025-14600',
    },
    // Currency/updated rows must NEVER overwrite publication_date with updatedAt/asOfDate.
    {
      catalog: 'sea',
      dataset: 'rules',
      datasetId: 'urn:rules',
      title: '42 CFR Part 483',
      pk: { id: 2 },
      asOfDate: '2025-10-01',
      updatedAt: '2026-01-05',
      dateKind: 'currency',
      stage: 'CFR',
      snippet: 'Plain string snippet fallback.',
      link: 'https://www.ecfr.gov/current/title-42/part-483',
    },
    // Invalid / oversized / control-char / unsafe URL fields fail closed (omitted).
    {
      catalog: 'sea',
      dataset: 'rules',
      datasetId: 'urn:rules',
      title: 'Sanitized Row',
      pk: { id: 3 },
      excerpt: 'x'.repeat(641),
      stage: 42,
      agency: 'bad\x00agency',
      dateKind: 'invented',
      updatedAt: '2026-02-01',
      link: 'javascript:alert(1)',
      snippet: 'Must not override invalid explicit excerpt.',
    },
    // Object snippet fallback when excerpt is absent.
    {
      catalog: 'sea',
      dataset: 'rules',
      datasetId: 'urn:rules',
      title: 'Object Snippet Row',
      pk: { id: 4 },
      snippet: {
        text: 'Matched term appears here.',
        spans: [
          [8, 12],
          [99, 120],
        ],
      },
    },
    // Partial/non-whole table with declared mapping must NOT leak unmapped H6 fields.
    {
      catalog: 'partial-cat',
      dataset: 'rules',
      datasetId: 'urn:rules',
      title: 'Partial Row',
      pk: { id: 5 },
      stage: 'Final Rule',
      agency: 'Secret Agency',
      excerpt: 'Secret abstract text.',
      updatedAt: '2026-01-01',
      asOfDate: '2025-01-01',
      dateKind: 'published',
      snippet: 'Secret snippet.',
    },
  ];

  const engine = new RowSearch(
    none,
    undefined,
    async (url) => {
      if (String(url).endsWith('/all-titles/search')) {
        return Response.json({
          catalog: 'all-titles',
          tables: [
            describe('rules', {
              catalog: 'sea',
              text: ['name'],
            } as Partial<RowTable>),
            { ...partialTable, catalog: 'partial-cat' },
          ],
          rows: superRows,
          more: false,
          unread: false,
        });
      }
      if (String(url).endsWith('/capabilities')) {
        return Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: 'urn:sea',
          capabilities: ['sparse'],
        });
      }
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        tables: [describe('rules', { text: ['name'], date: 'date', link: 'link' })],
        rows: [
          {
            dataset: 'rules',
            key: [10],
            title: 'Single Catalog H6 Rule',
            updatedAt: '2026-02-15',
            asOfDate: '2025-12-01',
            dateKind: 'updated',
            stage: 'Proposed Rule',
            agency: 'HHS',
            excerpt: 'Single-catalog abstract.',
            link: 'javascript:void(0)',
          },
          {
            dataset: 'rules',
            key: [11],
            title: 'Single Catalog Valid Link',
            date: '2025-03-01',
            updatedAt: '2026-02-15',
            dateKind: 'published',
            link: 'https://www.govinfo.gov/example',
          },
        ],
        more: false,
        unread: false,
      });
    },
    undefined,
    undefined,
    'https://titles.example/all-titles',
  );

  const superOut = await engine.searchAll(
    { query: 'rule', useSuperIndex: true, catalogIds: 'all' },
    { snapshots: [wholeSnap, partialSnap] },
  );
  const superHits = superOut.results as Array<Record<string, unknown>>;
  assert.equal(superHits.length, 5);
  assert.equal(superHits[0]?.publication_date, '2025-08-01');
  assert.equal(superHits[0]?.updatedAt, '2026-01-10');
  assert.equal(superHits[0]?.asOfDate, '2025-07-01');
  assert.equal(superHits[0]?.dateKind, 'published');
  assert.equal(superHits[0]?.stage, 'Final Rule');
  assert.equal(superHits[0]?.agency, 'CMS');
  assert.equal(
    superHits[0]?.excerpt,
    'Updates Medicare skilled nursing facility prospective payment rates for FY 2026.',
  );
  assert.equal(superHits[0]?.source_url, 'https://www.federalregister.gov/d/2025-14600');

  // Row 2: currency row has no publication_date, keeps asOfDate/updatedAt/dateKind, uses string snippet fallback.
  assert.equal('publication_date' in superHits[1]!, false);
  assert.equal(superHits[1]?.asOfDate, '2025-10-01');
  assert.equal(superHits[1]?.updatedAt, '2026-01-05');
  assert.equal(superHits[1]?.dateKind, 'currency');
  assert.equal(superHits[1]?.excerpt, 'Plain string snippet fallback.');

  // Row 3: invalid optional fields stripped; updatedAt kept distinct without populating publication_date.
  assert.equal('excerpt' in superHits[2]!, false);
  assert.equal('stage' in superHits[2]!, false);
  assert.equal('agency' in superHits[2]!, false);
  assert.equal('dateKind' in superHits[2]!, false);
  assert.equal('source_url' in superHits[2]!, false);
  assert.equal('publication_date' in superHits[2]!, false);
  assert.equal(superHits[2]?.updatedAt, '2026-02-01');

  // Row 4: object snippet preserved with out-of-bounds span filtered.
  assert.deepEqual(superHits[3]?.snippet, { text: 'Matched term appears here.', spans: [[8, 12]] });

  // Row 5: partial/non-whole table strips all unmapped H6 fields and snippet.
  assert.equal(superHits[4]?.title, 'Partial Row');
  for (const field of [
    'stage',
    'agency',
    'excerpt',
    'updatedAt',
    'asOfDate',
    'dateKind',
    'snippet',
  ]) {
    assert.equal(field in superHits[4]!, false, `partial table must not leak ${field}`);
  }

  // Single-catalog RowSearch.rows path preserves H6 fields, strips unsafe links, keeps updatedAt separate.
  const singleOut = await engine.search({ query: 'rule' }, { snapshot: wholeSnap });
  const singleHits = singleOut.results as Array<Record<string, unknown>>;
  assert.equal(singleHits.length, 2);
  assert.equal('publication_date' in singleHits[0]!, false);
  assert.equal('source_url' in singleHits[0]!, false);
  assert.equal(singleHits[0]?.updatedAt, '2026-02-15');
  assert.equal(singleHits[0]?.asOfDate, '2025-12-01');
  assert.equal(singleHits[0]?.dateKind, 'updated');
  assert.equal(singleHits[0]?.stage, 'Proposed Rule');
  assert.equal(singleHits[0]?.agency, 'HHS');
  assert.equal(singleHits[0]?.excerpt, 'Single-catalog abstract.');
  assert.equal(singleHits[1]?.publication_date, '2025-03-01');
  assert.equal(singleHits[1]?.updatedAt, '2026-02-15');
  assert.equal(singleHits[1]?.dateKind, 'published');
  assert.equal(singleHits[1]?.source_url, 'https://www.govinfo.gov/example');
});

test('fs-43ba recheck: local withheld snapshot strips unmapped dates/links/H6, empty date/link never shadow fallbacks, non-ISO dates fail closed, and checked() refuses enclave payloads', async () => {
  const localWithheld = {
    ...snapshot('local-w', ['rules'], true, 'secret'),
    audience: 'local' as const,
  } as CatalogSnapshot;
  const pubWhole = {
    ...snapshot('pub-w', ['rules'], true),
    catalog: {
      ...snapshot('pub-w', ['rules'], true).catalog,
      identities: [{ dataset: 'rules', kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
    },
  } as unknown as CatalogSnapshot;

  // P1-1 negative control: local snapshot with withheldColumns must strip unmapped publication_date, source_url, and H6 fields.
  const localEngine = new RowSearch(none, undefined, async (url) => {
    if (String(url).endsWith('/capabilities')) {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:local-w',
        capabilities: ['sparse'],
      });
    }
    return Response.json({
      schema_version: 'ddk-search-graph-v2',
      catalog: 'urn:local-w',
      tables: [describe('rules', { text: ['name'], date: undefined, link: undefined })],
      rows: [
        {
          dataset: 'rules',
          key: [1],
          title: 'Local Withheld Rule',
          date: '2025-08-01',
          link: 'https://www.federalregister.gov/d/2025-1',
          stage: 'Final Rule',
          agency: 'Secret Agency',
          excerpt: 'Should not leak.',
          updatedAt: '2026-01-01',
          asOfDate: '2025-07-01',
          dateKind: 'published',
        },
      ],
      more: false,
      unread: false,
    });
  });
  const localOut = await localEngine.search({ query: 'rule' }, { snapshot: localWithheld });
  const localHit = (localOut.results as Array<Record<string, unknown>>)[0]!;
  assert.equal(localHit.title, 'Local Withheld Rule');
  for (const field of [
    'publication_date',
    'source_url',
    'stage',
    'agency',
    'excerpt',
    'updatedAt',
    'asOfDate',
    'dateKind',
  ]) {
    assert.equal(field in localHit, false, `withheld local snapshot must strip ${field}`);
  }

  // P2-2 & P2-3: empty date/link never shadow valid publication_date/source_url; invalid non-ISO dates fail closed.
  const superEngine = new RowSearch(
    none,
    undefined,
    async (url) => {
      if (String(url).endsWith('/all-titles/search')) {
        return Response.json({
          catalog: 'all-titles',
          tables: [],
          rows: [
            {
              catalog: 'pub-w',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Fallback Date And Link',
              pk: { id: 1 },
              date: '',
              publication_date: '2025-09-15',
              link: '',
              source_url: 'https://www.govinfo.gov/content/pkg/FR-2025-09-15',
              updatedAt: 'not-a-date',
              asOfDate: '2025-02-31',
              dateKind: 'published',
            },
            {
              catalog: 'pub-w',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Quarter Date Kept',
              pk: { id: 2 },
              asOfDate: '2025-Q1',
              dateKind: 'currency',
              date: 'January 15, 2025',
            },
          ],
          more: false,
          unread: false,
        });
      }
      if (String(url).endsWith('/capabilities')) {
        return Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: 'urn:pub-w',
          capabilities: ['sparse'],
        });
      }
      // P2-1: checked() refuses enclave_private row payloads with 403 disclosure_refused.
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:pub-w',
        tables: [describe('rules', { text: ['name'] })],
        rows: [{ dataset: 'rules', key: [9], title: 'Secret', audienceScope: 'enclave_private' }],
        more: false,
        unread: false,
      });
    },
    undefined,
    undefined,
    'https://titles.example/all-titles',
  );
  const superOut = await superEngine.searchAll(
    { query: 'rule', useSuperIndex: true, catalogIds: 'all' },
    { snapshots: [pubWhole] },
  );
  const hits = superOut.results as Array<Record<string, unknown>>;
  assert.equal(hits.length, 2);
  assert.equal(hits[0]?.publication_date, '2025-09-15');
  assert.equal(hits[0]?.source_url, 'https://www.govinfo.gov/content/pkg/FR-2025-09-15');
  assert.equal('updatedAt' in hits[0]!, false);
  assert.equal('asOfDate' in hits[0]!, false);
  assert.equal(hits[1]?.asOfDate, '2025-Q1');
  assert.equal('publication_date' in hits[1]!, false);

  await assert.rejects(superEngine.search({ query: 'rule' }, { snapshot: pubWhole }), {
    code: 'disclosure_refused',
    status: 403,
  });
});

test('H6 explicit scalar-column provenance & synthetic dataset_overview cards (positive + planted negative controls)', async () => {
  const pin = 'a'.repeat(64);
  const lockPin = 'b'.repeat(64);
  const mkCompositeCatalog = (id: string, opts: { withheldKey?: boolean } = {}) => {
    // Public catalog with composite `agencies` + opaque `opaque_json` + scalar `id, name, abstract, doc_type, agency_code, html_url, pub_date`.
    // Mirrors `_definition_view`-pruned public catalogs where composite columns never count as `whole`.
    const paths = [
      ...(opts.withheldKey ? [] : [[{ field: 'id' }]]),
      [{ field: 'name' }],
      [{ field: 'abstract' }],
      [{ field: 'doc_type' }],
      [{ field: 'agency_code' }],
      [{ field: 'html_url' }],
      [{ field: 'pub_date' }],
      [{ field: 'agencies' }],
      [{ field: 'agencies' }, { each: true }],
      [{ field: 'agencies' }, { each: true }, { field: 'slug' }],
      [{ field: 'opaque_json' }],
    ];
    return {
      id,
      title: id.toUpperCase(),
      audience: 'public' as const,
      identity: { catalogSha256: pin, lockSha256: lockPin },
      definitions: {
        rules: {
          properties: [
            { name: 'id', logicalType: 'string' },
            { name: 'name', logicalType: 'string' },
            { name: 'abstract', logicalType: 'string' },
            { name: 'doc_type', logicalType: 'string' },
            { name: 'agency_code', logicalType: 'string' },
            { name: 'html_url', logicalType: 'string' },
            { name: 'pub_date', logicalType: 'string' },
            {
              name: 'agencies',
              logicalType: 'array',
              items: {
                name: 'item',
                logicalType: 'object',
                properties: [{ name: 'slug', logicalType: 'string' }],
              },
            },
            { name: 'opaque_json', logicalType: 'object' },
          ],
        },
      },
      catalog: {
        id: `urn:${id}`,
        extensions: { [ASSEMBLY]: { disclosedDefinitionPaths: { rules: paths } } },
        datasets: [{ alias: 'rules', id: 'urn:rules' }],
        identities: [{ dataset: 'rules', kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
        releases: [],
        versions: [{ id: 'v1', dataset: 'rules', retention: 'present' }],
        representations: [{ id: 'rules-file', version: 'v1', availability: 'available' }],
      },
      rowSearchUrl: `https://rows.example/${id}`,
    } as unknown as CatalogSnapshot;
  };

  const fullComposite = mkCompositeCatalog('comp-cat');
  const fullWithheldKey = mkCompositeCatalog('key-hide', { withheldKey: true });
  const wholeFlat = {
    ...snapshot('flat-cat', ['rules'], true),
    identity: { catalogSha256: pin, lockSha256: lockPin },
    catalog: {
      ...snapshot('flat-cat', ['rules'], true).catalog,
      identities: [{ dataset: 'rules', kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
    },
  } as unknown as CatalogSnapshot;

  const routingComposite = {
    id: 'comp-cat',
    title: 'COMP-CAT',
    audience: 'public' as const,
    rowSearchUrl: 'https://rows.example/comp-cat',
    catalog: {
      id: 'urn:comp-cat',
      datasets: [
        {
          id: 'urn:rules',
          alias: 'rules',
          versionId: 'v1',
          keyColumns: ['id'],
          disclosure: 'partial' as const,
          disclosedColumns: [
            'id',
            'name',
            'abstract',
            'doc_type',
            'agency_code',
            'html_url',
            'pub_date',
          ],
          withheldColumns: ['agencies', 'opaque_json'],
        },
      ],
    },
    identity: { catalogSha256: pin, lockSha256: lockPin },
    fullSnapshot: async () => fullComposite,
  };

  const routingWholeFlat = {
    id: 'flat-cat',
    title: 'FLAT-CAT',
    audience: 'public' as const,
    rowSearchUrl: 'https://rows.example/flat-cat',
    catalog: {
      id: 'urn:flat-cat',
      datasets: [
        {
          id: 'urn:rules',
          alias: 'rules',
          versionId: 'v1',
          keyColumns: ['id'],
          disclosure: 'disclosed' as const,
          disclosedColumns: ['id', 'name', 'note'],
          withheldColumns: [],
        },
      ],
    },
    identity: { catalogSha256: pin, lockSha256: lockPin },
    fullSnapshot: async () => wholeFlat,
  };

  const service = {
    fetch: async (url: string) => {
      if (String(url).endsWith('/all-titles/search')) {
        return Response.json({
          catalog: 'all-titles',
          tables: [],
          rows: [
            // Positive 1: composite-column table with pinned declaredRowTable + explicit verified scalar `columns` emits H6.
            {
              catalog: 'comp-cat',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'COPPA Final Rule',
              pk: { id: '2025-05904' },
              date: '2025-04-22',
              link: 'https://www.federalregister.gov/d/2025-05904',
              stage: 'Final Rule',
              agency: 'FTC',
              excerpt: 'Amends COPPA rule.',
              dateKind: 'published',
              columns: [
                'id',
                'name',
                'abstract',
                'doc_type',
                'agency_code',
                'html_url',
                'pub_date',
              ],
            },
            // Negative 1: same table WITHOUT `columns` survives via declaredRowTable but MUST strip all H6 fields.
            {
              catalog: 'comp-cat',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'No Columns Provenance Rule',
              pk: { id: '2025-05905' },
              date: '2025-04-23',
              stage: 'Final Rule',
              agency: 'FTC',
              excerpt: 'Must be stripped without columns provenance.',
              dateKind: 'published',
            },
            // Negative 2: `columns` naming composite `agencies` MUST fail closed (dropped!).
            {
              catalog: 'comp-cat',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Composite Leak Rule',
              pk: { id: '2025-05906' },
              stage: 'Final Rule',
              columns: ['id', 'name', 'agencies'],
            },
            // Negative 3: `columns` naming opaque `opaque_json` MUST fail closed (dropped!).
            {
              catalog: 'comp-cat',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Opaque Leak Rule',
              pk: { id: '2025-05907' },
              stage: 'Final Rule',
              columns: ['id', 'name', 'opaque_json'],
            },
            // Negative 4: `columns` naming withheld `secret` MUST fail closed (dropped!).
            {
              catalog: 'comp-cat',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Secret Column Rule',
              pk: { id: '2025-05908' },
              stage: 'Final Rule',
              columns: ['id', 'name', 'secret'],
            },
            // Negative 5: `dataset_overview` on composite (non-whole) table MUST fail closed (dropped!).
            {
              catalog: 'comp-cat',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Partial Overview',
              pk: { dataset_overview: true, dataset: 'rules' },
              stage: 'Dataset',
              excerpt: 'Must be dropped on non-whole table.',
            },
            // Positive 2: `dataset_overview` on wholly disclosed flat table admitted cleanly.
            {
              catalog: 'flat-cat',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Flat Rules Dataset (flat-cat/rules)',
              pk: { dataset_overview: true, dataset: 'rules' },
              stage: 'Dataset',
              excerpt: 'Public dataset rules (100 records).',
            },
            // Negative 6: forged overview with extra pk key MUST be dropped.
            {
              catalog: 'flat-cat',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Forged Extra Key Overview',
              pk: { dataset_overview: true, dataset: 'rules', extra: 'bad' },
              stage: 'Dataset',
            },
            // Negative 7: forged overview with mismatched dataset MUST be dropped.
            {
              catalog: 'flat-cat',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Forged Mismatched Dataset Overview',
              pk: { dataset_overview: true, dataset: 'other' },
              stage: 'Dataset',
            },
            // Negative 8: overview on dataset with withheld declared primary key MUST be dropped (P1-1).
            {
              catalog: 'key-hide',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Withheld Key Overview',
              pk: { dataset_overview: true, dataset: 'rules' },
              stage: 'Dataset',
            },
          ],
          more: false,
          unread: false,
        });
      }
      if (String(url).includes('/comp-cat/capabilities?tables=titles')) {
        return Response.json({
          catalog: 'urn:comp-cat',
          catalogSha256: pin,
          tables: {
            search: [
              describe('rules', {
                live: false,
                text: ['abstract', 'doc_type', 'agency_code'],
                date: 'pub_date',
                link: 'html_url',
              }),
            ],
          },
        });
      }
      return Response.json({ problem: 'missing' }, { status: 404 });
    },
  };

  const engine = new RowSearch(
    none,
    service,
    undefined,
    undefined,
    undefined,
    'https://titles.example/all-titles',
  );

  const out = await engine.searchAll(
    { query: 'coppa', useSuperIndex: true, catalogIds: 'all' },
    { snapshots: [routingComposite, routingWholeFlat, fullWithheldKey] },
  );
  const hits = out.results as Array<Record<string, unknown>>;
  // Surviving rows: Positive 1 (full H6), Negative 1 (no columns -> H6 stripped), Positive 2 (flat overview).
  // All 7 other planted negative controls MUST be dropped fail-closed!
  assert.equal(hits.length, 3);

  assert.equal(hits[0]?.title, 'COPPA Final Rule');
  assert.equal(hits[0]?.stage, 'Final Rule');
  assert.equal(hits[0]?.agency, 'FTC');
  assert.equal(hits[0]?.excerpt, 'Amends COPPA rule.');
  assert.equal(hits[0]?.dateKind, 'published');
  assert.equal(hits[0]?.publication_date, '2025-04-22');
  assert.equal(hits[0]?.source_url, 'https://www.federalregister.gov/d/2025-05904');

  assert.equal(hits[1]?.title, 'No Columns Provenance Rule');
  assert.equal(hits[1]?.publication_date, '2025-04-23');
  for (const field of ['stage', 'agency', 'excerpt', 'updatedAt', 'asOfDate', 'dateKind']) {
    assert.equal(field in hits[1]!, false, `missing columns must strip ${field}`);
  }

  assert.equal(hits[2]?.title, 'Flat Rules Dataset (flat-cat/rules)');
  assert.equal(hits[2]?.stage, 'Dataset');
  assert.equal(hits[2]?.excerpt, 'Public dataset rules (100 records).');
  const loc = hits[2]?.locator as Record<string, unknown>;
  assert.equal(loc.kind, 'dataset_overview');
  assert.equal('primaryKey' in loc, false);

  // Clean response with only valid cards must NOT flip degraded=true.
  const cleanEngine = new RowSearch(
    none,
    {
      fetch: async () =>
        Response.json({
          catalog: 'all-titles',
          tables: [],
          rows: [
            {
              catalog: 'flat-cat',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Flat Rules Dataset (flat-cat/rules)',
              pk: { dataset_overview: true, dataset: 'rules' },
              stage: 'Dataset',
              excerpt: 'Public dataset rules (100 records).',
            },
          ],
          more: false,
          unread: false,
        }),
    },
    undefined,
    undefined,
    undefined,
    'https://titles.example/all-titles',
  );
  const cleanOut = await cleanEngine.searchAll(
    { query: 'rules', useSuperIndex: true, catalogIds: 'all' },
    { snapshots: [routingWholeFlat] },
  );
  assert.equal((cleanOut.results as unknown[]).length, 1);
  assert.equal('degraded' in cleanOut, false);
});

test('fs-bha3: sanitizeCardExcerpt and snippet guards strip low-signal, letterless, control-char, and invalid-span payloads across all paths', async () => {
  const garbageValues: unknown[] = [
    '?',
    '.',
    '-',
    'N/A',
    'n/a',
    '202510',
    '202410',
    '2026',
    '2025-10',
    '2025.10',
    '(202510)',
    '-202510',
    '#202510',
    '2025_10',
    '2025, 2026',
    'none',
    'None',
    'None.',
    '(none)',
    '((null))',
    'null',
    'TBD',
    'unknown',
    'Unknown.',
    'placeholder',
    'bad\x00excerpt',
    '   ',
    'x'.repeat(641),
    42,
  ];
  for (const bad of garbageValues) {
    assert.equal(sanitizeCardExcerpt(bad), undefined, `expected reject for ${JSON.stringify(bad)}`);
    assert.equal(
      'excerpt' in extractH6CardFields({ excerpt: bad, stage: 'Final Rule' }),
      false,
      `extractH6CardFields must drop ${JSON.stringify(bad)}`,
    );
    const sanitized = sanitizeWireRowCardFields({ title: 'Keep', excerpt: bad });
    assert.equal(
      'excerpt' in sanitized,
      false,
      `sanitizeWireRowCardFields must drop ${JSON.stringify(bad)}`,
    );
    const sanitizedStrSnippet = sanitizeWireRowCardFields({ title: 'Keep', snippet: bad });
    assert.equal(
      'snippet' in sanitizedStrSnippet,
      false,
      `sanitizeWireRowCardFields must drop string snippet ${JSON.stringify(bad)}`,
    );
  }

  for (const good of [
    'Final rule amending 42 CFR 422.',
    'FY 2026 SNF payment update.',
    'Rule 2025-10 updates coverage.',
    '42 CFR',
    '5 USC',
    'Resolución 2025',
    '法律條文',
  ]) {
    assert.equal(sanitizeCardExcerpt(good), good);
    assert.equal(extractH6CardFields({ excerpt: good }).excerpt, good);
    assert.equal(sanitizeWireRowCardFields({ title: 'Keep', excerpt: good }).excerpt, good);
    assert.equal(sanitizeWireRowCardFields({ title: 'Keep', snippet: good }).snippet, good);
  }

  // Wire-row object snippet checks via sanitizeWireRowCardFields / sanitizeSearchAnswerCards.
  const badWireSnippets: unknown[] = [
    { text: '?', spans: [] },
    { text: '202510', spans: [] },
    { text: '202510', spans: [[99, 120]] },
    { text: 'None.', spans: [[0, 4]] },
    { text: 'bad\x00snippet', spans: [] },
    { text: 'x'.repeat(limits.snippet + 5), spans: [] },
    { text: 'Valid sentence here.', spans: [[0, 999]] },
    { text: 'Valid sentence here.', spans: [[-1, 5]] },
    { text: 'Valid sentence here.', spans: 'bad' },
    { text: '  Valid sentence here.', spans: [[2, 7]] },
    [],
  ];
  for (const bad of badWireSnippets) {
    const out = sanitizeWireRowCardFields({ title: 'Keep', snippet: bad });
    assert.equal('snippet' in out, false, `must drop bad wire snippet ${JSON.stringify(bad)}`);
  }
  const keptHighlighted = {
    title: 'Keep',
    snippet: { text: '202510', spans: [[0, 6]] as [number, number][] },
  };
  const keptValid = {
    title: 'Keep',
    snippet: { text: 'Final rule amending 42 CFR 422.', spans: [[0, 5]] as [number, number][] },
  };
  const keptRedacted = { title: 'Keep', snippet: { redacted: true } };
  const keptNull = { title: 'Keep', snippet: null };
  assert.equal(sanitizeWireRowCardFields(keptHighlighted), keptHighlighted);
  assert.equal(sanitizeWireRowCardFields(keptValid), keptValid);
  assert.equal(sanitizeWireRowCardFields(keptRedacted), keptRedacted);
  assert.equal(sanitizeWireRowCardFields(keptNull), keptNull);
  const answer = sanitizeSearchAnswerCards({
    rows: [keptValid, { title: 'Drop', snippet: { text: '202510', spans: [] } }],
  });
  assert.deepEqual(answer.rows[0]?.snippet, keptValid.snippet);
  assert.equal('snippet' in answer.rows[1]!, false);

  // End-to-end RowSearch super-index (string + object snippet) AND single-catalog RowSearch.search() snippet checks.
  const wholeCols = ['id', 'name', 'note'];
  const wholeSnap = {
    ...snapshot('sea', ['rules'], true),
    definitions: {
      rules: { properties: wholeCols.map((name) => ({ name, logicalType: 'string' })) },
    },
    catalog: {
      ...snapshot('sea', ['rules'], true).catalog,
      extensions: {
        [ASSEMBLY]: { disclosedDefinitionPaths: { rules: wholeCols.map((field) => [{ field }]) } },
      },
      identities: [{ dataset: 'rules', kind: 'key', fields: [{ path: [{ field: 'id' }] }] }],
    },
  } as unknown as CatalogSnapshot;
  const engine = new RowSearch(
    none,
    undefined,
    async (url) => {
      if (String(url).endsWith('/all-titles/search')) {
        return Response.json({
          catalog: 'all-titles',
          tables: [],
          rows: [
            {
              catalog: 'sea',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Punct',
              pk: { id: 1 },
              snippet: '?',
            },
            {
              catalog: 'sea',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Dot',
              pk: { id: 2 },
              snippet: '.',
            },
            {
              catalog: 'sea',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Edition',
              pk: { id: 3 },
              snippet: '202510',
            },
            {
              catalog: 'sea',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Placeholder',
              pk: { id: 4 },
              snippet: 'None.',
            },
            {
              catalog: 'sea',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'ObjPunct',
              pk: { id: 5 },
              snippet: { text: '?', spans: [] },
            },
            {
              catalog: 'sea',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'ObjEdition',
              pk: { id: 6 },
              snippet: { text: '202510', spans: [] },
            },
            {
              catalog: 'sea',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'ObjBadSpanEdition',
              pk: { id: 7 },
              snippet: { text: '202510', spans: [[99, 120]] },
            },
            {
              catalog: 'sea',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'Valid',
              pk: { id: 8 },
              snippet: 'Final rule amending 42 CFR 422.',
            },
            {
              catalog: 'sea',
              dataset: 'rules',
              datasetId: 'urn:rules',
              title: 'ObjHighlightedNumeric',
              pk: { id: 9 },
              snippet: { text: '202510', spans: [[0, 6]] },
            },
          ],
          more: false,
          unread: false,
        });
      }
      if (String(url).endsWith('/capabilities')) {
        return Response.json({
          schema_version: 'ddk-search-graph-v2',
          catalog: 'urn:sea',
          capabilities: ['sparse'],
        });
      }
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:sea',
        tables: [describe('rules', { text: ['name'] })],
        rows: [
          { dataset: 'rules', key: [1], title: 'SinglePunct', snippet: { text: '?', spans: [] } },
          {
            dataset: 'rules',
            key: [2],
            title: 'SingleEdition',
            snippet: { text: '202510', spans: [] },
          },
          {
            dataset: 'rules',
            key: [3],
            title: 'SinglePlaceholder',
            snippet: { text: 'None.', spans: [[0, 4]] },
          },
          {
            dataset: 'rules',
            key: [4],
            title: 'SingleCtrl',
            snippet: { text: 'bad\x00text', spans: [] },
          },
          {
            dataset: 'rules',
            key: [5],
            title: 'SingleValid',
            snippet: { text: 'Final rule amending 42 CFR 422.', spans: [[0, 5]] },
          },
          {
            dataset: 'rules',
            key: [6],
            title: 'SingleNumericMatch',
            snippet: { text: '202510', spans: [[0, 6]] },
          },
        ],
        more: false,
        unread: false,
      });
    },
    undefined,
    undefined,
    'https://titles.example/all-titles',
  );
  const out = await engine.searchAll(
    { query: 'rule', useSuperIndex: true, catalogIds: 'all' },
    { snapshots: [wholeSnap] },
  );
  const hits = out.results as Array<Record<string, unknown>>;
  assert.equal(hits.length, 9);
  for (let i = 0; i < 7; i++) {
    assert.equal(
      'excerpt' in hits[i]!,
      false,
      `hit ${i} (${String(hits[i]?.title)}) must omit garbage excerpt`,
    );
    assert.equal(
      'snippet' in hits[i]!,
      false,
      `hit ${i} (${String(hits[i]?.title)}) must omit garbage snippet`,
    );
  }
  assert.equal(hits[7]?.excerpt, 'Final rule amending 42 CFR 422.');
  assert.deepEqual(hits[8]?.snippet, { text: '202510', spans: [[0, 6]] });

  const singleOut = await engine.search({ query: 'rule' }, { snapshot: wholeSnap });
  const singleHits = singleOut.results as Array<Record<string, unknown>>;
  assert.equal(singleHits.length, 6);
  for (let i = 0; i < 4; i++) {
    assert.equal(
      'snippet' in singleHits[i]!,
      false,
      `single hit ${i} (${String(singleHits[i]?.title)}) must omit garbage snippet`,
    );
  }
  assert.deepEqual(singleHits[4]?.snippet, {
    text: 'Final rule amending 42 CFR 422.',
    spans: [[0, 5]],
  });
  assert.deepEqual(singleHits[5]?.snippet, { text: '202510', spans: [[0, 6]] });
});

test('ddk-a88j: searchSuperIndex handles punctuated/spaced identifiers, >20-hit limit=10, mirror dedup, implicit routing, and negative controls', async () => {
  const wholeCatalog = (id: string, dataset: string, pkCol: string) => ({
    id,
    title: id.toUpperCase(),
    audience: 'public' as const,
    identity: { catalogSha256: 'a'.repeat(64), lockSha256: 'b'.repeat(64) },
    catalog: {
      id: `urn:${id}`,
      version: '1',
      project: { id, version: '1' },
      audience: 'public' as const,
      datasets: [
        {
          id: `urn:${id}:${dataset}`,
          alias: dataset,
          title: dataset,
          role: 'primary',
          origin: 'official',
        },
      ],
      identities: [{ dataset, kind: 'key', fields: [{ path: [{ field: pkCol }] }] }],
      versions: [{ dataset, id: 'v1', retention: 'present' }],
      representations: [{ id: 'r1', version: 'v1', availability: 'available' }],
      releases: [],
      selections: [],
      relationships: [],
      recipes: [],
      extensions: {
        [ASSEMBLY]: {
          datasetDefinitions: {
            [dataset]: {
              properties: [
                { name: pkCol, logicalType: 'string' },
                { name: 'title', logicalType: 'string' },
              ],
            },
          },
          disclosedDefinitionPaths: {
            [dataset]: [[{ field: pkCol }], [{ field: 'title' }]],
          },
        },
      },
    },
    definitions: {
      [dataset]: {
        properties: [
          { name: pkCol, logicalType: 'string' },
          { name: 'title', logicalType: 'string' },
        ],
      },
    },
    report: { status: 'not_run' },
    capabilities: { read: false },
  }) as unknown as CatalogSnapshot;

  const docketSnap = wholeCatalog('spicygov', 'dockets', 'docket_id');
  const billSnapA = wholeCatalog('spicygov', 'congress-bills', 'bill_id');
  const billSnapB = wholeCatalog('congressional-tech', 'bills', 'bill_id');

  // isImplicitSuperIndexRequest alignment for identifier queries
  assert.equal(isImplicitSuperIndexRequest({ identifier: 'Public Law 117-58' }, true), true);
  assert.equal(
    isImplicitSuperIndexRequest(
      { identifier: 'EPA-HQ-OLEM-2019-0341', searchMode: 'identifier' },
      true,
    ),
    true,
  );
  assert.equal(isImplicitSuperIndexRequest({ identifier: 'Public Law 117-58' }, false), false);
  assert.equal(
    isImplicitSuperIndexRequest(
      { identifier: 'EPA-HQ-OLEM-2019-0341', searchMode: 'interpreted' },
      true,
    ),
    false,
  );
  assert.equal(
    isImplicitSuperIndexRequest(
      { identifier: 'EPA-HQ-OLEM-2019-0341', searchMode: 'literal' },
      true,
    ),
    false,
  );
  assert.equal(
    isImplicitSuperIndexRequest(
      { identifier: 'EPA-HQ-OLEM-2019-0341', dataset: 'dockets' },
      true,
    ),
    false,
  );

  // 25-hit backing store obeying payload.limit/page (verifies no limit=50 inflation trap!)
  const backingRows = Array.from({ length: 25 }, (_, i) => ({
    catalog: 'spicygov',
    dataset: 'dockets',
    datasetId: 'urn:spicygov:dockets',
    versionId: 'v1',
    key: [i === 0 ? 'EPA-HQ-OLEM-2019-0341' : `EPA-HIT-${i}`],
    pk: { docket_id: i === 0 ? 'EPA-HQ-OLEM-2019-0341' : `EPA-HIT-${i}` },
    title: i === 0 ? 'Exact Superfund Docket' : `Related Docket ${i}`,
    score: 2.5 - i * 0.05,
  }));
  const sentPayloads: Array<Record<string, unknown>> = [];
  let forceOverflow = false;
  let customRows: Array<Record<string, unknown>> | undefined;
  const engine = new RowSearch(
    none,
    undefined,
    async (url, init) => {
      assert.equal(String(url), 'https://titles.example/all-titles/search');
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentPayloads.push(body);
      if (customRows) {
        return Response.json({
          catalog: 'all-titles',
          tables: [],
          rows: customRows,
          more: false,
          unread: false,
        });
      }
      const reqLimit = Number(body.limit ?? 20);
      const reqPage = Number(body.page ?? 1);
      const start = (reqPage - 1) * reqLimit;
      const rows = forceOverflow
        ? backingRows.slice(0, reqLimit + 1)
        : backingRows.slice(start, start + reqLimit);
      return Response.json({
        catalog: 'all-titles',
        tables: [],
        rows,
        more: start + reqLimit < backingRows.length,
        unread: false,
      });
    },
    undefined,
    undefined,
    'https://titles.example/all-titles',
  );

  // 1. Punctuated identifier with >20 hits and limit=10 returns 10 rows (zero 503 broken()).
  const page1 = await engine.searchAll(
    {
      catalogIds: 'all',
      useSuperIndex: true,
      identifier: 'EPA-HQ-OLEM-2019-0341',
      limit: 10,
      page: 1,
    },
    { snapshots: [docketSnap] },
  );
  assert.equal((page1.results as unknown[]).length, 10);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.exactMatch, true);
  assert.equal(sentPayloads[0]?.query, 'EPA-HQ-OLEM-2019-0341');
  assert.equal(sentPayloads[0]?.identifier, undefined);
  assert.equal(sentPayloads[0]?.mode, 'sparse');
  assert.equal(sentPayloads[0]?.searchMode, 'identifier');
  assert.equal(sentPayloads[0]?.useSuperIndex, true);
  assert.equal(sentPayloads[0]?.limit, 10);
  assert.equal(sentPayloads[0]?.page, 1);

  const page2 = await engine.searchAll(
    {
      catalogIds: 'all',
      useSuperIndex: true,
      identifier: 'EPA-HQ-OLEM-2019-0341',
      limit: 10,
      page: 2,
    },
    { snapshots: [docketSnap] },
  );
  assert.equal((page2.results as unknown[]).length, 10);
  assert.equal(page2.hasMore, true);
  assert.equal(sentPayloads[1]?.limit, 10);
  assert.equal(sentPayloads[1]?.page, 2);

  // 2. Spaced identifier ("Public Law 117-58") works via both explicit and implicit super-index routing.
  const spacedExplicit = await engine.searchAll(
    {
      catalogIds: 'all',
      useSuperIndex: true,
      identifier: 'Public Law 117-58',
      query: 'bridges',
      limit: 10,
    },
    { snapshots: [docketSnap] },
  );
  assert.equal((spacedExplicit.results as unknown[]).length, 10);
  assert.equal(sentPayloads[2]?.query, 'Public Law 117-58 bridges');
  assert.equal(sentPayloads[2]?.identifier, undefined);

  const spacedImplicit = await engine.searchAll(
    {
      catalogIds: 'all',
      identifier: 'Public Law 117-58',
      query: 'Public Law 117-58',
      limit: 5,
    },
    { snapshots: [docketSnap] },
  );
  assert.equal((spacedImplicit.results as unknown[]).length, 5);
  assert.equal(sentPayloads[3]?.query, 'Public Law 117-58');

  // 3. Canonical mirror dedup inside searchSuperIndex keeps Tier-0 pinned #1 and collapses duplicates.
  customRows = [
    {
      catalog: 'spicygov',
      dataset: 'congress-bills',
      datasetId: 'urn:spicygov:congress-bills',
      versionId: 'v1',
      key: ['119-hr-99'],
      pk: { bill_id: '119-hr-99' },
      title: 'Higher-Scoring Body Mention',
      score: 2.9,
    },
    {
      catalog: 'spicygov',
      dataset: 'congress-bills',
      datasetId: 'urn:spicygov:congress-bills',
      versionId: 'v1',
      key: ['119-hr-1'],
      pk: { bill_id: '119-hr-1' },
      title: 'Exact Bill (SpicyGov)',
      score: 0.7,
    },
    {
      catalog: 'congressional-tech',
      dataset: 'bills',
      datasetId: 'urn:congressional-tech:bills',
      versionId: 'v1',
      key: ['119-HR-1'],
      pk: { bill_id: '119-HR-1' },
      title: 'Exact Bill (Mirror)',
      score: 0.9,
    },
  ];
  const deduped = await engine.searchAll(
    { catalogIds: 'all', useSuperIndex: true, identifier: '119-hr-1', limit: 10 },
    { snapshots: [billSnapA, billSnapB] },
  );
  assert.equal(deduped.exactMatch, true);
  assert.deepEqual(
    (deduped.results as Array<{ title: string }>).map((r) => r.title),
    ['Exact Bill (Mirror)', 'Higher-Scoring Body Mention'],
  );
  customRows = undefined;

  // 4. Negative controls: limit * page > 100 -> 400; search_fields != null -> 400; visibility_rank/local -> 403; overflow -> 503.
  await assert.rejects(
    engine.searchAll(
      { catalogIds: 'all', useSuperIndex: true, identifier: 'EPA-HQ-OLEM-2019-0341', limit: 40, page: 3 },
      { snapshots: [docketSnap] },
    ),
    { code: 'invalid_search_request', status: 400 },
  );
  await assert.rejects(
    engine.searchAll(
      {
        catalogIds: 'all',
        useSuperIndex: true,
        identifier: 'EPA-HQ-OLEM-2019-0341',
        search_fields: { text: ['title'] },
      },
      { snapshots: [docketSnap] },
    ),
    { code: 'invalid_search_request', status: 400 },
  );
  await assert.rejects(
    engine.searchAll(
      {
        catalogIds: 'all',
        useSuperIndex: true,
        identifier: 'EPA-HQ-OLEM-2019-0341',
        filters: { visibility_rank: ['1'] },
      },
      { snapshots: [docketSnap] },
    ),
    { code: 'disclosure_refused', status: 403 },
  );
  await assert.rejects(
    engine.searchAll(
      {
        catalogIds: 'all',
        useSuperIndex: true,
        identifier: 'EPA-HQ-OLEM-2019-0341',
        audienceScope: 'local',
      } as SereneDbSearchRequestInput,
      { snapshots: [docketSnap] },
    ),
    { code: 'disclosure_refused', status: 403 },
  );
  forceOverflow = true;
  await assert.rejects(
    engine.searchAll(
      { catalogIds: 'all', useSuperIndex: true, identifier: 'EPA-HQ-OLEM-2019-0341', limit: 10 },
      { snapshots: [docketSnap] },
    ),
    { code: 'search_unavailable', status: 503 },
  );
  forceOverflow = false;

  // Malformed hybrid, queryVector/queryVectorSpace, and incompatible searchMode fail closed 400.
  await assert.rejects(
    engine.searchAll(
      {
        catalogIds: 'all',
        useSuperIndex: true,
        identifier: 'EPA-HQ-OLEM-2019-0341',
        hybrid: { model: '', exact: 'yes' } as never,
      },
      { snapshots: [docketSnap] },
    ),
    { code: 'invalid_search_request', status: 400 },
  );
  await assert.rejects(
    engine.searchAll(
      {
        catalogIds: 'all',
        useSuperIndex: true,
        identifier: 'EPA-HQ-OLEM-2019-0341',
        queryVector: [0.1, 0.2],
        queryVectorSpace: 'sp1',
      },
      { snapshots: [docketSnap] },
    ),
    { code: 'invalid_search_request', status: 400 },
  );
  for (const badMode of ['interpreted', 'literal'] as const) {
    await assert.rejects(
      engine.searchAll(
        {
          catalogIds: 'all',
          useSuperIndex: true,
          identifier: 'EPA-HQ-OLEM-2019-0341',
          searchMode: badMode,
        },
        { snapshots: [docketSnap] },
      ),
      { code: 'invalid_search_request', status: 400 },
    );
  }
});
