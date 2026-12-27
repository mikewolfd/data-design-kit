/** What an AI assistant is told: the copied prompt, the plain-text pages and the MCP handshake. */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { APIRoute } from 'astro';
import {
  datasetPrompt,
  datasetText,
  moreColumnsText,
  rowPages,
  rowsText,
  searchText,
  sitePrompt,
  type RowsRead,
} from '../../src/lib/screens/assistant';
import { readyMade } from '../../src/lib/screens/ask';
import type { DatasetView } from '../../src/lib/screens/dataset-view';
import { rowAsked } from '../../src/lib/screens/follow';
import { answerPages } from '../../src/server/answer-page';
import { inferSqlDatasetBindings } from '../../src/server/read-binding';
import { GET as textGet } from '../../src/pages/api/ai';
import { GET as catalogGet } from '../../src/pages/api/catalogs/[id]';
import { search } from '../../style-guide/src/data/search';
import { lookouts } from '../../src/lib/screens/subjects';
import { rowsMentioning } from '../../src/server/cross-catalog';
import type { CatalogServicePort, SearchEnginePort } from '../../src/server/ports';
import { fail } from '../../src/server/shared';
import { GET as mcpGet, POST as mcpPost } from '../../src/pages/api/mcp';
import { resolveRequestContainer, setTestPlatformContainer } from '../../src/server/container';

const site = 'https://data.example';
const call = (route: APIRoute, path: string, init?: RequestInit) => {
  const request = new Request(`${site}${path}`, init);
  return route({
    url: new URL(request.url),
    request,
    locals: {},
    params: {},
  } as never) as Promise<Response>;
};
const open = async (query: string) => {
  const response = await call(textGet, `/api/ai${query}`);
  return {
    status: response.status,
    type: response.headers.get('content-type'),
    text: await response.text(),
  };
};
const observations = '?catalog=watershed&dataset=observations';

test('an assistant can go from the first address to the rows by following links', async () => {
  const start = /open (\S+)\. It is plain text/.exec(
    sitePrompt(site, 'Sample Warehouse').text,
  )?.[1];
  assert.equal(start, `${site}/api/ai`);
  const first = await open('');
  assert.match(first.type ?? '', /^text\/plain/);
  assert.ok(first.text.includes(`${site}/api/ai?catalog=watershed\n`));
  const catalog = await open('?catalog=watershed');
  assert.ok(catalog.text.includes(`${site}/api/ai${observations}`));
  const dataset = await open(observations);
  assert.match(dataset.text, /Nested readings are separate occurrences/);
  assert.match(dataset.text, /First rows \(14 rows, as CSV\)\. Every row is shown\./);
  assert.match(dataset.text, /^9007199254740993,ALDER,0\.200000000000000001,/m);
  assert.ok(dataset.text.includes(`${site}/api/ai?catalog=watershed&dataset=stations`));
});

test('every address in the prompt for code opens, and the SQL finds each table’s files by its version', async () => {
  const container = await resolveRequestContainer();
  const { catalogs } = await container.catalogService.list();
  const { text, about } = sitePrompt(site, 'Sample Warehouse', catalogs);
  assert.equal(about, undefined);
  const addresses = [...text.matchAll(/'(https\S+compact=1)'/g)].map(([, address]) => address!);
  assert.equal(addresses.length, catalogs.length);
  for (const address of addresses) {
    const { pathname, search } = new URL(address);
    const id = pathname.split('/').at(-1)!;
    const response = (await catalogGet({
      url: new URL(address),
      request: new Request(address),
      locals: {},
      params: { id },
    } as never)) as Response;
    assert.equal(response.status, 200, search);
    /* The SQL in the prompt reads these names. */
    const { id: said, catalog } = JSON.parse(await response.text());
    assert.equal(said, id);
    const versions = new Map(
      catalog.versions.map((item: { id: string; dataset: string }) => [item.id, item.dataset]),
    );
    const aliases = new Set(catalog.datasets.map((item: { alias: string }) => item.alias));
    for (const { version } of catalog.representations)
      assert.ok(aliases.has(versions.get(version)), `${id}: ${version}`);
  }
  /* Doing the work itself comes first, then a connection, then pages, and carrying them across by hand last. */
  const order = [
    'If you can run code',
    '/api/mcp',
    'If you can only open web pages',
    'If you can do none',
  ];
  const places = order.map((words) => text.indexOf(words));
  assert.ok(
    places.every((at, i) => at > (places[i - 1] ?? 0)),
    String(places),
  );
  assert.match(text, /My question: $/);
});

test('a prompt can be about one catalog, and still helps when the list did not open', () => {
  const shelves = [
    { id: 'a', title: 'Alpha' },
    { id: 'b', title: 'Beta' },
  ];
  const one = sitePrompt(site, 'Sample Warehouse', shelves, 'b');
  assert.equal(one.about, 'Beta');
  assert.match(one.text, /catalogs\/b\?compact=1/);
  assert.doesNotMatch(one.text, /catalogs\/a|CATALOG/);
  assert.deepEqual(one.catalogs, [`${site}/api/catalogs/b?compact=1`]);
  assert.equal(sitePrompt(site, 'Sample Warehouse', shelves).catalogs.length, shelves.length);
  assert.deepEqual(sitePrompt(site, 'Sample Warehouse').catalogs, [`${site}/api/catalogs`]);
  const none = sitePrompt(site, 'Sample Warehouse').text;
  assert.doesNotMatch(none, /```sql|CATALOG'/);
  assert.match(none, /1\. If you can’t run code[\s\S]*2\. If you can only open web pages/);
});

test('an assistant that can open nothing learns how to write an address for the person', () => {
  const formIn = (text: string) => /https:\S+sql=\S+/.exec(text)![0];
  const whole = sitePrompt(site, 'Sample Warehouse').text;
  assert.ok(whole.includes(`${site}/api/ai?q=voting+equipment`));
  assert.equal(
    new URL(formIn(whole)).searchParams.get('sql'),
    'SELECT COLUMN FROM "ALIAS" LIMIT 20',
  );
  const { catalog, dataset } = view.place;
  const read = { ...view, read: view.read ?? {} } as never;
  const address = new URL(formIn(datasetPrompt(read, site).text));
  assert.equal(address.searchParams.get('catalog'), catalog);
  assert.equal(address.searchParams.get('sql'), `SELECT COLUMN FROM "${dataset}" LIMIT 20`);
  /* With no rows here, there is nothing an address could work out. */
  assert.doesNotMatch(
    datasetPrompt({ ...view, read: undefined } as never, site).text,
    /&sql=SELECT/,
  );
});

test('a dataset’s prompt reads its own files, and asks the catalog for a long list of them', () => {
  const files = (n: number) => ({
    urls: Array.from({ length: n }, (_, at) => `https://files.example/${at}.parquet`),
    resource: 'urn:rep',
  });
  const text = (n: number) =>
    datasetPrompt({ ...view, facts: view.facts, files: files(n) } as never, site).text;
  assert.match(text(1), /read_parquet\('https:\/\/files\.example\/0\.parquet'\)/);
  assert.match(text(2), /0\.parquet',\s+'https:\/\/files\.example\/1\.parquet'/);
  const many = text(51);
  assert.doesNotMatch(many, /files\.example/);
  assert.match(many, /51 Parquet files/);
  assert.match(many, /= 'urn:rep'/);
  assert.doesNotMatch(datasetPrompt(view, site).text, /```sql/);
});

test('a dataset’s page has short addresses that count and rank, ready to open', () => {
  const page = (ready: { says: string; sql: string }[]) =>
    datasetText(site, view, { sql: true, ready, own: { joins: [], entries: [] } });
  const sql = 'SELECT "party", count(*) AS n FROM "votes" GROUP BY 1 ORDER BY 2 DESC LIMIT 20';
  const text = page([
    { says: 'Rows for each party', sql },
    { says: 'Too long', sql: `SELECT ${'x'.repeat(250)}` },
  ]);
  const href = /Rows for each party:\n {2}(\S+)/.exec(text)?.[1];
  assert.equal(new URL(href!).searchParams.get('sql'), sql);
  assert.doesNotMatch(text, /Too long/);
  assert.match(text, /check that the page you get repeats your SQL/);
});

test('a value is looked up in the whole dataset, and none is told apart from not looked', async () => {
  const found = await open(`${observations}&column=station_code&value=ALDER`);
  assert.match(found.text, /exactly "ALDER" \(7 rows, as CSV\)\. Every match is shown\./);
  const none = await open(`${observations}&column=station_code&value=NOPE`);
  assert.match(none.text, /exactly "NOPE": none\. The whole dataset was checked\./);
  for (const [column, value] of [
    ['readings', 'x'],
    ['no_such_column', 'x'],
    ['id', 'not a number'],
  ]) {
    const { text } = await open(`${observations}&column=${column}&value=${value}`);
    assert.doesNotMatch(text, /none\. The whole dataset was checked/, column);
    assert.match(text, /can’t be looked up|nothing was looked/, column);
  }
});

/** Puts another reader behind the pages, and a time limit that the test decides. */
async function withReader(
  t: TestContext,
  late: AbortSignal,
  read: (real: () => Promise<unknown>) => Promise<unknown>,
) {
  const container = await resolveRequestContainer();
  const real = container.catalogService;
  t.after(() => setTestPlatformContainer(undefined));
  setTestPlatformContainer({
    ...container,
    catalogService: new Proxy(real, {
      get: (service, name) => {
        if (name === 'read') return (body: unknown) => read(() => service.read(body));
        const found = Reflect.get(service, name) as unknown;
        return typeof found === 'function' ? found.bind(service) : found;
      },
    }),
  });
  t.mock.method(AbortSignal, 'timeout', () => late);
}

test('part of a value is looked up too, and offered where a whole value isn’t found', async () => {
  const part = await open(`${observations}&column=station_code&contains=lde`);
  assert.match(
    part.text,
    /station_code contains "lde" \(7 rows, as CSV\)\. Every match is shown\./,
  );
  assert.match(part.text, /showing the rows found: \S+find=station_code&has=lde/);
  const whole = await open(`${observations}&column=station_code&value=lde`);
  assert.match(whole.text, /exactly "lde": none/);
  assert.match(whole.text, /capital letters:\n\S+column=station_code&contains=lde/);
  const none = await open(`${observations}&column=station_code&contains=nope`);
  assert.match(none.text, /contains "nope": none\. The whole dataset was checked\./);
  assert.doesNotMatch(none.text, /exactly the same matches/);
  const number = await open(`${observations}&column=id&contains=99`);
  assert.match(number.text, /doesn’t hold text/);
  assert.equal((await open(`${observations}&column=station_code&contains=a&value=b`)).status, 400);
});

test('a reader that never answers is given up on, and the page still says what is known', async (t) => {
  const stop = new AbortController();
  await withReader(t, stop.signal, () => {
    setTimeout(() => stop.abort(), 20);
    return new Promise(() => {});
  });
  for (const more of ['', '&column=station_code&value=ALDER']) {
    const { status, text } = await open(`${observations}${more}`);
    assert.equal(status, 200);
    assert.match(text, /took too long .* This does not mean there are none/);
    assert.match(text, /Nested readings are separate occurrences/);
  }
});

test('rows read before the time was up are not given as matches', async (t) => {
  const stop = new AbortController();
  /* The time runs out after the first rows arrive and before the value is looked for. */
  await withReader(t, stop.signal, async (real) => {
    const answer = await real();
    queueMicrotask(() => queueMicrotask(() => stop.abort()));
    return answer;
  });
  const { text } = await open(`${observations}&column=station_code&value=NOPE`);
  assert.match(text, /exactly "NOPE": reading took too long/);
  assert.doesNotMatch(text, /9007199254740993/);
});

const rowOf = (address: string) => {
  const url = new URL(address);
  return [
    url.pathname,
    url.searchParams.get('dataset'),
    { ...rowAsked(url.searchParams.get('row')) },
  ];
};

test('every row an assistant reads comes with the page that opens that row for a person', async () => {
  const id = { $number: '9007199254740993' };
  const { text: all } = await open(observations);
  const [first] = /^1\. (\S+)$/m.exec(all)?.slice(1) ?? [];
  assert.deepEqual(rowOf(first!), ['/table', 'observations', { id }]);
  assert.match(all, /^14\. https/m);
  const { text: one } = await open(`${observations}&column=id&value=${id.$number}`);
  const page = /Page for people, showing the row found: (\S+)/.exec(one)?.[1];
  assert.deepEqual(rowOf(page!), ['/table', 'observations', { id }]);
  const { text: some } = await open(`${observations}&column=station_code&value=ALDER`);
  const rows = /Page for people, showing the rows found: (\S+)/.exec(some)?.[1];
  assert.deepEqual(rowOf(rows!), ['/table', 'observations', { station_code: 'ALDER' }]);
  assert.match(some, /^7\. https/m);
  const { text: none } = await open(`${observations}&column=station_code&value=NOPE`);
  assert.match(none, /showing the same look-up: \S+find=station_code&is=NOPE/);
});

test('no page is promised for rows the site can’t look up again', () => {
  const place = { catalog: 'c', dataset: 'd' };
  const rows = [{ id: 'a', part: 2 }] as never;
  const closed = rowPages(site, { place, keys: ['id'], structured: false }, rows);
  assert.deepEqual(closed, [null]);
  const [open] = rowPages(site, { place, keys: ['id', 'part'], structured: true }, rows);
  assert.deepEqual(rowOf(open!), ['/table', 'd', { id: 'a', part: 2 }]);
});

test('column notes arrive whole, and a page that shortens them says so', () => {
  const says = 'Counts witnesses. Leaves out written statements.';
  const noted = (n: number) => ({
    ...view,
    columns: Array.from({ length: n }, (_, at) => ({ name: `c${at}`, label: '', type: '', says })),
  });
  const text = (n: number) => datasetPrompt({ ...noted(n), read: undefined } as never, site).text;
  assert.match(text(2), /c1: Counts witnesses\. Leaves out written statements\./);
  const long = datasetPrompt(
    {
      ...noted(100),
      columns: noted(100).columns.map((c) => ({ ...c, says: says.repeat(20) })),
    } as never,
    site,
  ).text;
  assert.match(long, /only the first sentence of each note\. The full notes are at/);
  assert.doesNotMatch(long, /Leaves out written/);
});

test('a wide dataset lists its other columns at the next address', () => {
  const wide = {
    ...view,
    columns: Array.from({ length: 320 }, (_, at) => ({ name: `c${at}`, label: '', type: '' })),
  } as unknown as DatasetView;
  const next = / at (\S+from=150)/.exec(datasetPrompt(wide, site).text)?.[1];
  assert.ok(next);
  const second = moreColumnsText(site, wide, 150);
  assert.match(second, /^- c150$/m);
  assert.doesNotMatch(second, /^- c(149|300)$/m);
  assert.match(second, /20 more columns, at \S+from=300/);
  assert.match(moreColumnsText(site, wide, 300), /^- c319$/m);
});

test('a ranking is offered only for an amount with a name beside it', () => {
  const column = (name: string) => ({ name, label: name, type: 'string' });
  const made = (amounts: string[], texts: string[]) =>
    readyMade({
      table: 't',
      counts: [],
      amounts: amounts.map(column),
      texts: texts.map(column),
    } as never).map(({ sql }) => sql);
  assert.deepEqual(made(['panel_order', 'total_usd'], ['code', 'brand_name']), [
    'SELECT "brand_name", "total_usd" FROM "t" ORDER BY 2 DESC LIMIT 20',
  ]);
  assert.deepEqual(made(['panel_order'], ['brand_name']), []);
  assert.deepEqual(made(['total_usd'], ['State_Abbr']), []);
});

test('an answer from SQL leads to the page where a person can run the same SQL', async () => {
  const container = await resolveRequestContainer();
  const base = await container.catalogService.snapshot('watershed');
  const snapshot = { ...base, capabilities: { ...base.capabilities, sql: true } };
  const pagesOf = (sql: string) =>
    answerPages(site, snapshot, sql, inferSqlDatasetBindings(snapshot, sql));
  const joined = 'SELECT count(*) FROM "observations" JOIN stations USING (station_code)';
  const { opens, pages } = pagesOf(joined);
  assert.equal(opens, true);
  const url = new URL(pages[0]!);
  assert.equal(url.pathname, '/ask');
  assert.equal(url.searchParams.get('sql'), joined);
  assert.deepEqual([url.searchParams.get('dataset'), ...url.searchParams.getAll('table')].sort(), [
    'observations',
    'stations',
  ]);
  const long = pagesOf(`${joined} WHERE ${'true AND '.repeat(300)} true`);
  assert.equal(long.opens, false);
  assert.ok(long.pages.every((page) => new URL(page).pathname === '/dataset'));
});

test('MCP rows and hits carry the page that shows each one to a person', async () => {
  const response = await call(mcpPost, '/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'catalog_read',
        arguments: { catalogId: 'watershed', dataset: 'observations', limit: 2 },
      },
    }),
  });
  const { result } = JSON.parse(await response.text());
  assert.equal(result.structuredContent.rowPages.length, 2);
  assert.deepEqual(rowOf(result.structuredContent.rowPages[0]), [
    '/table',
    'observations',
    { id: { $number: '9007199254740993' } },
  ]);
  assert.equal(result.structuredContent.rows.length, 2);
});

test('a request it cannot answer is refused with a code', async () => {
  for (const [query, status, code] of [
    [`${observations}&column=id`, 400, 'invalid_request'],
    ['?catalog=watershed&from=-1', 400, 'invalid_request'],
    ['?catalog=nowhere', 404, 'unknown_catalog'],
    ['?catalog=watershed&dataset=nothing', 404, 'dataset_not_found'],
  ] as const) {
    const answer = await open(query);
    assert.equal(answer.status, status, query);
    assert.equal(JSON.parse(answer.text).error.code, code, query);
  }
});

test('without a row search, a search says that rows were not searched', async () => {
  const { text } = await open('?q=station');
  assert.match(text, /Synthetic station register/);
  assert.match(text, /The rows themselves were not searched/);
  assert.match((await open('?q=zebra')).text, /Search for "zebra": nothing found/);
});

const view = {
  title: 'Votes',
  publisher: 'Senate office',
  place: { catalog: 'senate', dataset: 'votes' },
  columns: [{ name: 'yea', label: 'Yea', type: 'integer' }],
  before: [],
  made: {},
  facts: {
    source: {
      name: 'Where it came from',
      stated: false,
      short: 'Original source not named',
      lines: [],
    },
    updated: { name: 'Last updated', stated: false, short: 'Last update not stated', lines: [] },
    covers: { name: 'What it covers', stated: false, lines: [] },
    leavesOut: { name: 'What it leaves out', stated: false, lines: [] },
    terms: { name: 'Terms of use', stated: false, lines: [] },
    note: [],
    makers: [],
  },
  downloads: [],
  link: `${site}/dataset`,
  citation: 'Senate office.',
  read: {},
} as unknown as DatasetView;
const told = (read: RowsRead) =>
  datasetText(site, view, {
    read,
    asked: { column: 'yea', value: '5' },
    own: { joins: [], entries: [] },
  });

test('a page that is not the whole dataset says that the next rows are not here', () => {
  const part = told({ rows: [{ yea: 5 }], columns: [], left: 0, all: false, stopped: false });
  assert.match(part, /There may be more matches\. This page can’t show the rows after these\./);
});

test('a look that stopped early never reads as nothing there', () => {
  const early = told({ rows: [], columns: [], left: 0, all: false, stopped: true });
  assert.match(early, /This does not mean there are none/);
  assert.doesNotMatch(early, /The whole dataset was checked/);
});

test('long values are cut and the page says so, and exact numbers keep every digit', () => {
  const columns = ['text', 'n'].map((name) => ({ name, label: name, type: '' }));
  const { text, cut } = rowsText(
    [{ text: 'a'.repeat(500), n: { $number: '9007199254740993' } }] as never,
    columns,
  );
  assert.ok(cut);
  assert.equal(text, `text,n\r\n${'a'.repeat(300)}…,9007199254740993`);
});

test('the MCP address follows the handshake that connecting assistants expect', async () => {
  const post = (message: object) =>
    call(mcpPost, '/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(message),
    });
  const heard = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(heard.status, 202);
  assert.equal(await heard.text(), '');
  assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 200);
  const listening = await call(mcpGet, '/api/mcp', { headers: { accept: 'text/event-stream' } });
  assert.equal(listening.status, 405);
  assert.equal((await call(mcpGet, '/api/mcp')).status, 200);
});

const names = new Map([
  ['money', 'Money'],
  ['money/gifts', 'Gifts to candidates'],
  ['quiet', 'Quiet catalog'],
]);
const engineThat = (searchAll: SearchEnginePort['searchAll'], on = true) =>
  ({ isConfigured: () => on, searchAll }) as SearchEnginePort;
const service = {
  list: async () => ({
    catalogs: [{ id: 'money' }, { id: 'quiet', capabilities: { search: false } }],
  }),
  snapshot: async (id: string) => ({ id }),
} as unknown as CatalogServicePort;
const searched = async (engine: SearchEnginePort, catalog?: string, from = service) =>
  searchText(site, 'acme', [], {
    looked: 9,
    silent: [],
    rows: await rowsMentioning(from, engine, {
      query: 'acme',
      limit: 2,
      ...(catalog ? { catalog } : {}),
    }),
    titles: names,
  });

test('a search finds rows in every catalog, with a way to open each one', async () => {
  let asked: unknown;
  const text = await searched(
    engineThat(async (request, { snapshots }) => {
      asked = [request.query, request.limit, snapshots.map(({ id }) => id)];
      return {
        hasMore: true,
        results: [
          {
            title: 'ACME PAC',
            publication_date: '2026-01-02T00:00:00Z',
            source_url: 'https://publisher.example/1',
            snippet: { text: 'Donor:\nACME PAC' },
            locator: { catalogId: 'money', dataset: 'gifts', primaryKey: { gift_id: 'a b' } },
          },
          {
            title: 'Acme',
            source_url: 'javascript:alert(1)',
            snippet: { text: 'withheld words', redacted: true },
            locator: { catalogId: 'money', dataset: 'gifts', primaryKey: { file: 'x', line: 2 } },
          },
        ],
      };
    }),
  );
  assert.deepEqual(asked, ['acme', 2, ['money']]);
  assert.match(text, /no dataset is about it, but rows mention it/);
  assert.match(text, /the best 2, and there are more/);
  assert.match(
    text,
    /- ACME PAC \(2026-01-02\), in Gifts to candidates\n {2}Says: Donor: ACME PAC/,
  );
  assert.ok(
    text.includes(`Row: ${site}/api/ai?catalog=money&dataset=gifts&column=gift_id&value=a+b`),
  );
  assert.match(text, /Page for people: \S+\/table\?catalog=money&dataset=gifts&row=\S+a\+b/);
  assert.match(text, /Source: https:\/\/publisher\.example\/1/);
  assert.match(text, /Row key: file=x, line=2/);
  assert.doesNotMatch(text, /withheld words|javascript:/);
  assert.match(text, /Not all rows were searched in: Quiet catalog\./);
});

test('a row whose key is bytes is never offered as an address that looks it up', async () => {
  const link_key = { type: 'binary', encoding: 'base64', value: 'AAECAwQFBgc=' };
  const text = await searched(
    engineThat(async () => ({
      results: [
        {
          title: 'Eviction',
          locator: { catalogId: 'money', dataset: 'gifts', primaryKey: { link_key } },
        },
      ],
    })),
    'money',
  );
  assert.doesNotMatch(text, /column=link_key/);
  assert.match(text, /Dataset: \S+catalog=money&dataset=gifts\n/);
  assert.match(text, /Row key: link_key=AAECAwQFBgc=/);
});

test('a key of bytes that the search writes as plain text is known by the type in the catalog', async () => {
  const link_key = '021dcf492de59023';
  const identities = [
    {
      dataset: 'gifts',
      kind: 'key',
      fields: [{ path: [{ field: 'link_key' }], virtual: false, physicalType: 'fixed[8]' }],
    },
  ];
  const definitions = {
    gifts: { properties: [{ name: 'link_key', logicalType: 'string', physicalType: 'fixed[8]' }] },
  };
  const engine = engineThat(async () => ({
    results: [
      {
        title: 'Eviction',
        locator: { catalogId: 'money', dataset: 'gifts', primaryKey: { link_key } },
      },
      {
        title: 'Rent',
        locator: { catalogId: 'money', dataset: 'loans', primaryKey: { link_key } },
      },
    ],
  }));
  for (const known of [{ catalog: { identities } }, { catalog: {}, definitions }]) {
    const text = await searched(engine, 'money', {
      ...service,
      snapshot: async (id: string) => ({ id, ...known }),
    } as unknown as CatalogServicePort);
    assert.doesNotMatch(text, /dataset=gifts&column=/);
    assert.match(text, /Row key: link_key=021dcf492de59023/);
    /* The same name in another table is ordinary text there, and still opens. */
    assert.match(text, /dataset=loans&column=link_key&value=021dcf492de59023/);
  }
});

test('no rows, no row search and a failed row search are three different answers', async () => {
  const none = await searched(engineThat(async () => ({ results: [], hasMore: false })));
  assert.match(none, /nothing found/);
  assert.match(none, /not everything was searched/);
  assert.match(none, /No row matches in what was fully searched/);
  assert.match(none, /Not all rows were searched in: Quiet catalog\./);
  const whole = await searched(
    engineThat(async () => ({ results: [] })),
    'money',
  );
  assert.match(whole, /The rows were searched too, and none matches/);
  const off = await searched(engineThat(undefined, false));
  assert.match(off, /The rows themselves were not searched/);
  const broken = await searched(
    engineThat(async () => {
      throw new Error('down');
    }),
  );
  assert.match(broken, /did not answer, so a row may still mention this/);
  const unindexed = engineThat(async () => fail('search_not_indexed', 'Not indexed.'));
  assert.match(await searched(unindexed, 'quiet'), /The rows themselves were not searched/);
  for (const text of [off, broken]) assert.doesNotMatch(text, /none matches/);
});

test('tables that were not fully searched are named, the first five and then a count', async () => {
  const text = await searched(
    engineThat(async () => ({
      results: [],
      skippedCatalogs: Array.from({ length: 7 }, (_, at) => ({
        catalogId: 'money',
        reason: `t${at}:not_fully_searched`,
      })),
    })),
    'money',
  );
  assert.match(
    text,
    /searched in: money\/t0, money\/t1, money\/t2, money\/t3, money\/t4, 2 other tables\. A row there/,
  );
});

test('a catalog that never answers is named, and the rows of the others are still given', async (t) => {
  t.mock.method(AbortSignal, 'timeout', () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(new DOMException('late', 'TimeoutError')), 20);
    return stop.signal;
  });
  const hit = (catalogId: string, title: string) => ({
    title,
    locator: { catalogId, dataset: 'd', primaryKey: { id: title } },
  });
  const several = {
    list: async () => ({ catalogs: ['money', 'votes', 'slow', 'down'].map((id) => ({ id })) }),
    snapshot: async (id: string) => ({ id }),
  } as unknown as CatalogServicePort;
  const engine = engineThat(async (_, { snapshots }) => {
    const id = snapshots[0]?.id ?? '';
    if (id === 'slow') return new Promise(() => {});
    if (id === 'down') throw new Error('down');
    return { results: [hit(id, `${id} 1`), hit(id, `${id} 2`)] };
  });
  const found = await rowsMentioning(several, engine, { query: 'acme', limit: 3 });
  assert.ok(found.outcome === 'looked');
  assert.deepEqual(
    found.hits.map(({ title }) => title),
    ['money 1', 'votes 1', 'money 2'],
  );
  assert.equal(found.more, true);
  assert.deepEqual(found.unread, ['slow', 'down']);
  const only = await rowsMentioning(several, engine, { query: 'acme', limit: 3, catalog: 'slow' });
  assert.deepEqual(only, { outcome: 'failed' });
});

test('a state and a subject no table is about both lead somewhere, and say what was not checked', () => {
  const entry = (id: string, title: string, columns: string[], more = {}) => ({
    id: `spicygov/${id}`,
    publisher: 'SpicyGov',
    title,
    columns,
    joins: 0,
    rows: true,
    kept: false,
    leads: false,
    ...more,
  });
  const entries = [
    entry('leases', 'Office leases', ['state'], { states: [{ column: 'state', holds: 'abbr' }] }),
    entry('congress-bills', 'Bills in Congress', ['title']),
  ];
  const asked = (query: string) =>
    searchText(site, query, search(entries, query), {
      looked: 2,
      silent: [],
      rows: { outcome: 'closed' },
      titles: new Map(),
      elsewhere: lookouts(
        query,
        entries,
        [
          { id: 'spicygov/congress-bills', column: 'title', holds: 'Bills in Congress' },
          { id: 'spicygov/gone', column: 'title', holds: 'A table that left' },
        ],
        [],
      ),
    });
  const state = asked('new mexico');
  assert.match(state, /no dataset is only about it, but 1 can be narrowed to the state/);
  assert.match(state, /None was checked for rows of New Mexico/);
  assert.match(state, /dataset=leases&column=state&value=NM/);
  assert.doesNotMatch(state, /every subject/);
  const subject = asked("tenants' evictions");
  assert.match(subject, /nothing found/);
  const one = asked('evictions');
  assert.match(one, /Bills in Congress: .*sql=SELECT/);
  assert.match(
    decodeURIComponent(one).replaceAll('+', ' '),
    /strpos\(lower\("title"\), 'eviction'\) > 0/,
  );
  /* A table is about leases, so nobody is sent to look for them in the titles of bills. */
  assert.doesNotMatch(asked('leases in ohio'), /every subject/);
});
