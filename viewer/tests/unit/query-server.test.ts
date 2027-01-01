import assert from 'node:assert/strict';
import test from 'node:test';
import type { APIRoute } from 'astro';
import type { Question } from '../../query-server/shared';
import type { CatalogSnapshot } from '../../src/domain/types';
import { questionsOf } from '../../src/lib/screens/ask';
import { GET as textGet } from '../../src/pages/api/ai';
import { resolveRequestContainer, setTestPlatformContainer } from '../../src/server/container';
import { CloudflareEdgeCatalogService } from '../../src/server/cloudflare-platform';
import { askRecipe, askSql, patience } from '../../src/server/query-server';
import type { CatalogServicePort, CloudflareServiceFetcherLike } from '../../src/server/ports';

const { catalogService } = await resolveRequestContainer();
const real = await catalogService.snapshot('watershed');
/** The sample catalog as Cloudflare would serve it: its files at a public address, and no reader here. */
const snapshot: CatalogSnapshot = structuredClone(real);
snapshot.capabilities = { read: true, query: false, inBrowser: true, assistantSql: true };
for (const file of snapshot.catalog.representations)
  if (file.availability === 'available') {
    file.location = `https://publisher.example/${encodeURIComponent(file.id)}.parquet`;
    delete file.members;
  }
const service = {
  snapshot: async () => snapshot,
  companion: catalogService.companion.bind(catalogService),
} as unknown as CatalogServicePort;
const serverThat = (said: object, status = 200) => {
  const heard: Question[] = [];
  const server: CloudflareServiceFetcherLike = {
    fetch: async (_, init) => {
      heard.push(JSON.parse(String(init?.body)) as Question);
      return Response.json(said, { status });
    },
  };
  return { server, heard };
};
const answer = { rows: [{ n: 14 }], columns: ['n'], more: false };
const question = questionsOf(snapshot).find(({ blanks }) => blanks.length)!;
const { catalogSha256 } = snapshot.identity;
const binding = Object.values(question.run!.bindings)[0]!;
const request = { catalogId: 'watershed', catalogSha256, bindings: { observations: binding } };

test('SQL goes to the query server with the publisher’s addresses, and the answer names what it read', async () => {
  const { server, heard } = serverThat(answer);
  const sql = 'SELECT count(*) AS n FROM observations';
  const result = await askSql(service, server, { ...request, sql });
  assert.equal(heard[0]?.sql, sql);
  assert.match(heard[0]?.tables[0]?.urls[0] ?? '', /^https:\/\/publisher\.example\//);
  assert.deepEqual(result.rows, [{ n: 14 }]);
  assert.deepEqual(result.bindings, { observations: binding });
  assert.equal(result.continuation, 'complete');
});

test('another copy of the catalog, or options it can’t honor, are refused before anything runs', async () => {
  const { server, heard } = serverThat(answer);
  for (const [more, code] of [
    [{ catalogSha256: '0'.repeat(64) }, 'catalog_mismatch'],
    [{ explain: true }, 'invalid_request'],
    [{ columnsByBinding: { observations: ['id'] } }, 'invalid_request'],
    [{ bindings: {} }, 'invalid_binding'],
    [{ sql: ' ' }, 'invalid_request'],
  ] as const)
    await assert.rejects(askSql(service, server, { ...request, sql: 'SELECT 1', ...more }), {
      code,
    });
  assert.equal(heard.length, 0);
});

test('a publisher’s question runs with the assistant’s values, and only values it takes', async () => {
  const { server, heard } = serverThat(answer);
  const { bindings } = question.run!;
  const recipe = { ...request, bindings, recipeId: question.id };
  const name = question.blanks[0]!.name;
  await askRecipe(service, server, { ...recipe, parameters: { [name]: 0.5 } });
  assert.match(heard[0]?.sql ?? '', /0\.5/);
  assert.doesNotMatch(heard[0]?.sql ?? '', /\$\w/);
  for (const parameters of [{ [name]: '1 OR true' }, { other: 1 }, {}])
    await assert.rejects(askRecipe(service, server, { ...recipe, parameters }), {
      code: 'invalid_request',
    });
  const other = { observations: { ...binding, versionId: 'another' } };
  await assert.rejects(
    askRecipe(service, server, { ...recipe, bindings: other, parameters: { [name]: 1 } }),
    { code: 'recipe_inputs' },
  );
  assert.equal(heard.length, 1);
});

test('a question that is turned away goes back to the line, and a known answer is not asked for again', async (t) => {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  t.after(() =>
    had
      ? Object.defineProperty(globalThis, 'caches', had)
      : Reflect.deleteProperty(globalThis, 'caches'),
  );
  const prevSiteUrl = process.env.DDK_SITE_URL;
  process.env.DDK_SITE_URL = 'https://ddk.spicygov.ai';
  t.after(() => {
    if (prevSiteUrl === undefined) delete process.env.DDK_SITE_URL;
    else process.env.DDK_SITE_URL = prevSiteUrl;
  });
  const kept = new Map<string, Response>();
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        match: async (key: string) => kept.get(key)?.clone(),
        put: async (key: string, value: Response) => void kept.set(key, value),
      },
    },
  });
  let asked = 0;
  const server = {
    fetch: async () => {
      asked += 1;
      return Response.json(asked < 3 ? { problem: 'busy' } : answer);
    },
  };
  const first = await askSql(service, server as never, { ...request, sql: 'SELECT 1' });
  assert.equal(asked, 3);
  const again = await askSql(service, server as never, { ...request, sql: 'SELECT 1' });
  assert.equal(asked, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(again)), JSON.parse(JSON.stringify(first)));
  await askSql(service, server as never, { ...request, sql: 'SELECT 2' });
  await askSql(service, server as never, { ...request, sql: 'SELECT random()' });
  await askSql(service, server as never, { ...request, sql: 'SELECT random()' });
  assert.equal(asked, 6, 'other SQL is asked, and SQL that changes is asked each time');
  assert.ok(kept.size > 0);
  for (const key of kept.keys()) {
    assert.match(key, /^https:\/\/ddk\.spicygov\.ai\/answer\/[a-f0-9]{64}$/);
    assert.equal(key.includes('.internal'), false);
  }
  const ages = [...kept.values()].map((value) => value.headers.get('cache-control'));
  assert.deepEqual(new Set(ages), new Set(['public, max-age=3600']));
  /* The publisher can change a live file at any time, and its address and version stay the same. */
  const live = structuredClone(snapshot);
  for (const file of live.catalog.representations) file.sourceMode = 'live_external';
  const liveService = { ...service, snapshot: async () => live } as CatalogServicePort;
  kept.clear();
  await askSql(liveService, server as never, { ...request, sql: 'SELECT 3' });
  assert.equal([...kept.values()][0]!.headers.get('cache-control'), 'public, max-age=60');
});

test('each way it can fail is told apart', async (t) => {
  const { lineMs } = patience;
  t.after(() => void (patience.lineMs = lineMs));
  patience.lineMs = 0;
  for (const [said, code] of [
    [{ problem: 'sql', says: 'no column x' }, 'invalid_sql'],
    [{ problem: 'time' }, 'query_deadline'],
    [{ problem: 'memory' }, 'query_budget'],
    [{ problem: 'busy' }, 'server_busy'],
    [{ surprise: true }, 'query_unavailable'],
  ] as const)
    await assert.rejects(
      askSql(service, serverThat(said, 500).server, { ...request, sql: 'SELECT 1' }),
      { code },
    );
});

test('an assistant that can only open links gets an answer over the whole dataset', async (t) => {
  t.after(() => setTestPlatformContainer(undefined));
  const { server } = serverThat({ ...answer, more: true });
  setTestPlatformContainer({
    ...(await resolveRequestContainer()),
    catalogService: { ...service, sql: (body: unknown) => askSql(service, server, body) },
  } as never);
  const open = async (query: string) => {
    const url = new URL(`https://data.example/api/ai${query}`);
    const response = await (textGet as APIRoute)({
      url,
      request: new Request(url),
      locals: {},
    } as never);
    return { status: response.status, text: await response.text() };
  };
  const sql = encodeURIComponent('SELECT count(*) AS n FROM "observations"');
  const { text } = await open(`?catalog=watershed&sql=${sql}`);
  assert.match(text, /^n\r?\n14$/m);
  assert.match(text, /don’t total or count these/);
  assert.equal((await open('?catalog=watershed&sql=SELECT+1')).status, 400);
  assert.equal((await open(`?sql=${sql}`)).status, 400);
});

test('part of a text is looked for by the query server, a few rows at a time where they are large', async () => {
  const look = async (said: (limit: number) => object, more: object = {}) => {
    const heard: Question[] = [];
    const queryServer: CloudflareServiceFetcherLike = {
      fetch: async (_, init) => {
        heard.push(JSON.parse(String(init?.body)) as Question);
        return Response.json(said(heard.at(-1)!.limit));
      },
    };
    const edge = Object.assign(Object.create(CloudflareEdgeCatalogService.prototype), {
      queryServer,
      snapshot: service.snapshot,
    });
    const filters = [{ column: 'note', op: 'contains', value: "O'Hare" }];
    const wanted = { filters, limit: 100, offset: 0, ...more };
    return { found: await edge.lookInside(snapshot, binding, wanted), heard };
  };
  const rows = [{ id: 1, note: 'near O’Hare' }];
  const columns = ['id', 'note'];
  const large = await look(
    (limit) => (limit > 10 ? { problem: 'size' } : { rows, columns, more: true }),
    { columns, offset: 20 },
  );
  assert.deepEqual(large.found, { rows, columns, more: true });
  assert.deepEqual(
    large.heard.map(({ limit }) => limit),
    [100, 10],
  );
  assert.match(
    large.heard[0]!.sql,
    /^SELECT "id", "note" FROM \(SELECT \* FROM "searched" WHERE contains\(.*'O''Hare'.*\)\) OFFSET 20$/,
  );
  /* Nothing is made up when the server can't say, and other questions never reach it. */
  assert.equal((await look(() => ({ problem: 'time' }))).found, undefined);
  for (const filters of [[], [{ column: 'note', op: 'eq', value: 'a' }]]) {
    const { found, heard } = await look(() => ({ rows, columns, more: false }), { filters });
    assert.deepEqual([found, heard.length], [undefined, 0]);
  }
  /* An already-aborted signal never reaches queryServer.fetch. */
  let calls = 0;
  const abortedEdge = Object.assign(Object.create(CloudflareEdgeCatalogService.prototype), {
    queryServer: {
      fetch: async () => {
        calls += 1;
        return Response.json({ rows, columns, more: false });
      },
    },
    snapshot: service.snapshot,
  });
  const already = new AbortController();
  already.abort();
  const wanted = {
    filters: [{ column: 'note', op: 'contains', value: 'test' }],
    limit: 10,
    offset: 0,
  };
  assert.equal(await abortedEdge.lookInside(snapshot, binding, wanted, already.signal), undefined);
  assert.equal(calls, 0);

  /* An active signal is forwarded and cancels both in-flight requests and busy retry backoff. */
  const active = new AbortController();
  let seenAborted = false;
  const cancellableEdge = Object.assign(Object.create(CloudflareEdgeCatalogService.prototype), {
    queryServer: {
      fetch: async (_: unknown, init?: RequestInit) => {
        calls += 1;
        init?.signal?.addEventListener(
          'abort',
          () => {
            seenAborted = true;
          },
          { once: true },
        );
        active.abort();
        return Response.json({ problem: 'busy' });
      },
    },
    snapshot: service.snapshot,
  });
  const start = performance.now();
  assert.equal(
    await cancellableEdge.lookInside(snapshot, binding, wanted, active.signal),
    undefined,
  );
  assert.equal(calls, 1);
  assert.equal(seenAborted, true);
  assert.ok(performance.now() - start < 250, 'abort must stop busy retry backoff immediately');
});

test('a link to a table too large to read here is followed by the query server', async () => {
  const unfinished = { status: 'unknown', outcome: 'incomplete', rows: [], columns: [], binding };
  const follow = async (said: object, value: unknown = "O'Hare", cursor?: string) => {
    const { server, heard } = serverThat(said);
    const edge = Object.assign(Object.create(CloudflareEdgeCatalogService.prototype), {
      queryServer: server,
      read: async () => unfinished,
      snapshot: service.snapshot,
    });
    const filters = [{ column: 'id', op: 'eq', value }];
    const input = { catalogId: 'watershed', catalogSha256, ...binding, filters, limit: 25, cursor };
    return { result: await edge.readLinked(input, { link: ['a'] }), heard };
  };
  const rows = [{ id: "O'Hare" }];
  const found = await follow({ rows, columns: ['id'], more: true });
  assert.equal(found.heard[0]?.sql, `SELECT * FROM linked WHERE "id" = 'O''Hare'`);
  assert.deepEqual(found.result.rows, rows);
  assert.match(found.result.reason, /catalog_query/);
  assert.equal((await follow({ rows: [], columns: ['id'], more: false })).result.status, 'ok');
  /* Text that DuckDB took for a number is no match, and a failure says what the first read said. */
  assert.equal(
    (await follow({ rows: [{ id: 7 }], columns: ['id'], more: false }, '7')).result,
    unfinished,
  );
  assert.equal((await follow({ problem: 'time' })).result, unfinished);
  for (const { result, heard } of [await follow(answer, 7), await follow(answer, 'a', 'next')]) {
    assert.equal(result, unfinished);
    assert.equal(heard.length, 0);
  }
});
