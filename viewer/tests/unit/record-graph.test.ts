import assert from 'node:assert/strict';
import duck from '@duckdb/duckdb-wasm/blocking';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import type { CatalogSnapshot, ExactObject } from '../../src/domain/types';
import type { RecordGraph } from '../../src/domain/record-graph';
import {
  followPath,
  pathSQL,
  reverse,
  suggestPaths,
  type Walk,
} from '../../src/lib/graph-traversal';
import { linkKey, type RecordPage } from '../../src/lib/record-navigation';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';
import { recordGraph } from '../../src/server/record-graph';

const require = createRequire(import.meta.url);
let conn: ReturnType<Awaited<ReturnType<typeof duck.createDuckDB>>['connect']>;
const walk: Walk = async (arcs, start, depth) =>
  arcs.length
    ? conn
        .query(pathSQL(arcs, start, depth))
        .toArray()
        .map((row) => String(row.route).split(',').map(Number))
    : [];
before(async () => {
  const db = await duck.createDuckDB(
    {
      base: {
        mainWorker: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-base.worker.cjs'),
        mainModule: require.resolve('@duckdb/duckdb-wasm/dist/duckdb-base.wasm'),
      },
    },
    new duck.VoidLogger(),
    duck.NODE_RUNTIME,
  );
  await db.instantiate();
  conn = db.connect();
});
after(() => conn?.close());
const signal = new AbortController().signal;

test('a new registration joins the graph through its own pinned import, subject to disclosure', async () => {
  const fixture = fixturePins.find((r) => r.id === 'watershed')!;
  const original = structuredClone(
    await new CatalogStore([
      { ...fixture, mode: 'fixture', directory: resolve('fixtures/watershed') },
    ]).snapshot(fixture.id),
  );
  original.capabilities.rowAction = true;
  const extra = structuredClone(original);
  extra.id = 'other-network';
  extra.catalog.id = 'urn:catalog:new-network';
  extra.identity.catalogSha256 = 'a'.repeat(64);
  extra.catalog.imports = {
    upstream: {
      id: original.catalog.id,
      audience: original.audience,
      lockSha256: original.identity.lockSha256,
    },
  };
  const relationship = extra.catalog.relationships[0]!;
  relationship.scope = 'version_pair';
  relationship.target = { catalog: 'upstream', dataset: 'stations', paths: [[{ field: 'code' }]] };
  const catalogs: CatalogSnapshot[] = [original, extra];
  const store = {
    list: async () => ({ catalogs, unavailable: [] }),
    snapshot: async (id: string) => catalogs.find((s) => s.id === id)!,
  };
  const graph = await recordGraph(store, signal);
  assert.equal(graph.incomplete, false);
  assert.equal(graph.edges.length, 2);
  const seed = graph.nodes.find((n) => n.catalogId === extra.id)!;
  assert.equal(seed.binding.releaseId, 'urn:ddk-viewer:fixture:watershed:release:2');
  const routes = await suggestPaths(
    graph,
    { ...seed, title: 'Other', records: [{ station_code: 'N' }], index: 0 },
    walk,
  );
  assert.deepEqual(
    routes.map((path) => path.map((s) => [s.direction, graph.nodes[s.target.node].datasetTitle])),
    [
      [
        ['forward', 'Synthetic station register'],
        ['reverse', 'Watershed observations'],
      ],
    ],
  );
  assert.doesNotMatch(JSON.stringify(graph), /datasetDefinitions|storageLocation|https?:/);
  extra.catalog.imports.upstream.lockSha256 = '0'.repeat(64);
  assert.equal((await recordGraph(store, signal)).edges.length, 1);
  extra.catalog.imports.upstream.lockSha256 = original.identity.lockSha256;
  Object.assign(relationship.source, { when: { field: 'restricted_key', equals: 'yes' } });
  assert.equal((await recordGraph(store, signal)).edges.length, 1);
  extra.capabilities.rowAction = false;
  assert.equal((await recordGraph(store, signal)).edges.length, 1);
  assert.equal(
    (
      await recordGraph(
        {
          ...store,
          snapshot: async (id) => {
            if (id === extra.id) throw new Error('offline');
            return original;
          },
        },
        signal,
      )
    ).incomplete,
    true,
  );
});

test('DuckDB traverses simple paths, retains alternatives and enforces bounds', async () => {
  assert.deepEqual(
    await walk(
      [
        [0, 1],
        [1, 0],
        [1, 2],
        [0, 2],
        [2, 3],
      ],
      0,
      2,
    ),
    [[0], [3], [0, 2], [3, 4]],
  );
  assert.equal(
    (
      await walk(
        Array.from({ length: 20 }, () => [0, 1]),
        0,
        6,
      )
    ).length,
    8,
  );
  assert.throws(() => pathSQL([[0, 1]], 0, 7));
  assert.throws(() => pathSQL([[0, '1), (0,2' as unknown as number]], 0, 2));
});

const graph: RecordGraph = {
  incomplete: false,
  nodes: ['A', 'B', 'C'].map((id, i) => ({
    catalogId: id,
    catalogSha256: String(i).repeat(64),
    catalogTitle: id,
    datasetTitle: 'Example',
    binding: { datasetId: 'names', versionId: 'v1', representationId: 'rows' },
  })),
  edges: [
    {
      id: 'assignment',
      source: { node: 0, fields: ['series', 'number'], when: { field: 'kind', equals: 'bill' } },
      target: { node: 1, fields: ['session', 'id'] },
      nulls: 'skip',
    },
    {
      id: 'people',
      source: { node: 2, fields: ['person'] },
      target: { node: 1, fields: ['owner'] },
      nulls: 'skip',
    },
  ],
};
const exact = { $number: '9007199254740993' };
const source = { kind: 'bill', series: 'x', number: exact, other: 'private' };
function page(i: number, ...records: ExactObject[]): RecordPage {
  return { ...graph.nodes[i]!, title: 'Example', records, index: 0 };
}
const origin = page(0, source);

test('a route must allow both adjacent conditions on the same intermediate record', async () => {
  const other = structuredClone(graph);
  other.edges[0]!.target.when = { field: 'kind', equals: 'person' };
  other.edges[1]!.target.when = {
    all: [
      { field: 'kind', equals: 'organization' },
      { field: 'listed', equals: true },
    ],
  };
  assert.deepEqual(await suggestPaths(other, origin, walk), []);
  assert.deepEqual(await suggestPaths(other, page(2, { person: 'Ada' }), walk), []);
  other.edges[0]!.target.when = { field: 'kind', equals: 'organization' };
  assert.equal((await suggestPaths(other, origin, walk)).length, 1);
});

test('record traversal deduplicates reads, not matching rows, and checks the return route anew', async () => {
  const [steps] = await suggestPaths(graph, origin, walk);
  const middle = page(
    1,
    { session: 'x', id: exact, owner: 'Ada', rank: 1 },
    { session: 'x', id: exact, owner: 'Ada', rank: 2 },
  );
  const end = page(2, { person: 'Ada' });
  const calls: unknown[] = [];
  const result = await followPath(graph, origin, steps, walk, signal, async (p, link) => {
    calls.push([link.direction, linkKey(p.records[p.index], link)]);
    return p === origin ? middle : end;
  });
  assert.deepEqual(calls.slice(), [
    ['forward', { series: 'x', number: exact, kind: 'bill' }],
    ['reverse', { owner: 'Ada' }],
  ]);
  assert.deepEqual(
    result.paths.map(([p]) => p.records[p.index].rank),
    [1, 2],
  );
  const back = await followPath(
    graph,
    result.paths[1][1],
    [...steps].reverse().map(reverse),
    walk,
    signal,
    async (p, link) => {
      calls.push([link.direction, linkKey(p.records[p.index], link)]);
      return p.catalogId === 'C' ? middle : origin;
    },
  );
  assert.deepEqual(back.paths[0][1].records, [source]);
  assert.deepEqual(calls.slice(2), [
    ['forward', { person: 'Ada' }],
    ['reverse', { session: 'x', id: exact }],
  ]);
});

test('incomplete keys, wrong namespace, stale selections, missing and refused lookups stay distinct', async () => {
  for (const row of [
    { series: 'x', kind: 'bill' },
    { ...source, kind: 'case' },
    { ...source, number: null },
  ])
    assert.deepEqual(await suggestPaths(graph, page(0, row), walk), []);
  assert.deepEqual(await suggestPaths(graph, { ...origin, catalogSha256: 'changed' }, walk), []);
  assert.deepEqual(
    await suggestPaths(
      graph,
      { ...origin, binding: { ...origin.binding, releaseId: 'old' } },
      walk,
    ),
    [],
  );
  const [steps] = await suggestPaths(graph, origin, walk);
  const missing = await followPath(graph, origin, steps, walk, signal, async () => undefined);
  assert.deepEqual(missing, { paths: [], partial: false, stopped: 1 });
  await assert.rejects(
    followPath(graph, origin, steps, walk, signal, async () => {
      throw new Error('withheld');
    }),
    /withheld/,
  );
  const partial = await followPath(graph, origin, steps, walk, signal, async (p) =>
    p === origin ? page(1, ...Array.from({ length: 25 }, (_, owner) => ({ owner }))) : undefined,
  );
  assert.deepEqual(partial, { paths: [], partial: true, stopped: 2 });
});
