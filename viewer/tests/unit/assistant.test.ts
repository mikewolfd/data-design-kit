/** What an AI assistant is told: the copied prompt, the plain-text pages and the MCP handshake. */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { APIRoute } from 'astro';
import {
  datasetText,
  rowsText,
  searchText,
  sitePrompt,
  type RowsRead,
} from '../../src/lib/screens/assistant';
import type { DatasetView } from '../../src/lib/screens/dataset-view';
import { GET as textGet } from '../../src/pages/api/ai';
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
const searched = async (engine: SearchEnginePort, catalog?: string) =>
  searchText(site, 'acme', [], {
    looked: 9,
    silent: [],
    rows: await rowsMentioning(service, engine, {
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
  assert.match(text, /Source: https:\/\/publisher\.example\/1/);
  assert.match(text, /Row key: file=x, line=2/);
  assert.doesNotMatch(text, /withheld words|javascript:/);
  assert.match(text, /Not all rows were searched in: Quiet catalog\./);
});

test('no rows, no row search and a failed row search are three different answers', async () => {
  const none = await searched(engineThat(async () => ({ results: [], hasMore: false })));
  assert.match(none, /nothing found/);
  assert.match(none, /not everything was searched/);
  assert.match(none, /No row matches in the catalogs that were fully searched/);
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
