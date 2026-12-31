/** An index made for an earlier catalog release answers only where nothing it was made from has changed. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { SearchGraphManifestV2 } from '../../search-server/rows';
import { searchGraphWorker, type SearchGraphWorkerEngine } from '../../search-server/serve';
import type { CatalogSnapshot } from '../../src/domain/types';
import { ExactResolveClient, GraphQueryClient } from '../../src/server/graph-query';
import type { SearchEnginePort } from '../../src/server/ports';
import { RowSearch } from '../../src/server/row-search';
import { ASSEMBLY } from '../../src/server/shared';

const contract = JSON.parse(
  readFileSync(new URL('../../../examples/search-graph-v2-wire.json', import.meta.url), 'utf8'),
);
const OLD = 'a'.repeat(64);
const NEW = 'b'.repeat(64);
const NEXT = 'c'.repeat(64);
const HOME = 'urn:rel:home';
const TWIN = 'urn:rel:twin';

type Json = Record<string, any>;
const column = (name: string, logicalType = 'string', description = 'As first written.') => ({
  name,
  logicalType,
  description,
});

/** The catalog a reader sees: a later release than the index, with the same files unless a test changes it. */
function release(change: (catalog: Json, definitions: Json) => void = () => {}): CatalogSnapshot {
  const columns = {
    ships: ['ship_id', 'name', 'notes', 'kind', 'port_id', 'twin_id', 'end_year'],
    ports: ['port_id', 'port_name'],
  };
  const aliases = Object.keys(columns) as (keyof typeof columns)[];
  const definitions: Json = Object.fromEntries(
    aliases.map((alias) => [
      alias,
      { name: alias, properties: columns[alias].map((name) => column(name)) },
    ]),
  );
  const link = (id: string, from: string, to: string, field: string) => ({
    id,
    source: { dataset: 'ships', paths: [[{ field: from }]] },
    target: { dataset: to, paths: [[{ field }]] },
    match: 'equal',
    nulls: 'skip',
    meaning: 'As first written.',
  });
  const catalog: Json = {
    id: 'urn:test:harbor',
    audience: 'public',
    datasets: aliases.map((alias) => ({ alias, id: `urn:test:${alias}` })),
    identities: [
      { dataset: 'ships', kind: 'key', fields: [{ path: [{ field: 'ship_id' }] }] },
      { dataset: 'ports', kind: 'key', fields: [{ path: [{ field: 'port_id' }] }] },
    ],
    versions: aliases.map((alias) => ({
      id: `urn:test:version:${alias}:1`,
      dataset: alias,
      retention: 'present',
    })),
    representations: aliases.map((alias) => ({
      id: `rep-${alias}`,
      version: `urn:test:version:${alias}:1`,
      availability: 'available',
    })),
    releases: [],
    relationships: [
      link(HOME, 'port_id', 'ports', 'port_id'),
      link(TWIN, 'twin_id', 'ships', 'ship_id'),
    ],
    extensions: {
      [ASSEMBLY]: {
        disclosedDefinitionPaths: Object.fromEntries(
          aliases.map((alias) => [alias, columns[alias].map((field) => [{ field }])]),
        ),
      },
    },
  };
  change(catalog, definitions);
  return {
    id: 'harbor',
    title: 'Harbor',
    audience: 'public',
    identity: { catalogSha256: NEW },
    definitions,
    catalog,
    rowSearchUrl: 'https://index.example/harbor',
    exactKeyUrl: 'https://index.example/harbor',
    graphIndexUrl: 'https://index.example/harbor',
  } as unknown as CatalogSnapshot;
}

function madeFrom(): SearchGraphManifestV2 {
  const { catalog } = release();
  const table = (dataset: string, key: string[]) => ({
    dataset,
    datasetId: `urn:test:${dataset}`,
    versionId: `urn:test:version:${dataset}:1`,
    key,
    live: false,
  });
  return {
    schema_version: 'ddk-search-graph-v2',
    catalog: 'urn:test:harbor',
    catalogSha256: OLD,
    capabilities: ['sparse', 'facets', 'exact_resolve', 'graph_neighbors', 'graph_paths'],
    planes: {
      search: [
        {
          ...table('ships', ['ship_id']),
          title: 'name',
          text: ['notes'],
          facets: ['kind'],
          index: 'i',
          rows: 1,
          long: 0,
        },
      ],
      exactKeys: [
        {
          ...table('ships', ['ship_id']),
          lookupIndexes: [
            { name: 'by_name', fields: ['name'], keyEncoding: 'raw', cardinality: 'one-to-many' },
          ],
          payloadFields: ['name', 'kind'],
          index: 'i',
          rows: 1,
        },
      ],
      graph: {
        index: 'i',
        nodes: 2,
        edges: 2,
        nodeTables: [
          {
            nodeIndex: 0,
            external: false,
            ...table('ships', ['ship_id']),
            edgeColumns: ['end_year'],
          },
          { nodeIndex: 1, external: false, ...table('ports', ['port_id']), edgeColumns: [] },
        ],
        edgeTypes: catalog.relationships.map((link, at) => {
          const { source, target, match, nulls } = link;
          return { edgeTypeId: at, id: link.id, link: { source, target, match, nulls } };
        }),
        linksLeftOut: [],
      },
    },
  };
}

const none = {
  isConfigured: () => false,
  facets: async () => assert.fail('nothing else may answer'),
} as unknown as SearchEnginePort;
const hop = (edgeId: string, dataset: string, key: string) => ({
  edgeId,
  direction: 'out',
  target: { dataset, key: [key], external: false },
});

/** The real search server over a made-up engine, and the three clients that ask it. */
function harbor(manifest = madeFrom(), { oldServer = false } = {}) {
  const asked: string[] = [];
  const stored = { manifest };
  const base = { schema_version: 'ddk-search-graph-v2', catalog: 'urn:test:harbor' };
  const engine: SearchGraphWorkerEngine = {
    search: async () => [],
    facets: async () => ({
      ...base,
      dataset: 'ships',
      facets: { kind: [{ value: 'tug', count: 1 }] },
    }),
    resolve: async () => ({
      ...base,
      tables: stored.manifest.planes.exactKeys,
      matches: [{ dataset: 'ships', primaryKey: ['S1'], payload: { name: 'Aurora', kind: 'tug' } }],
    }),
    graphNeighbors: async () => ({
      ...base,
      neighbors: [hop(HOME, 'ports', 'P1'), hop(TWIN, 'ships', 'S2')],
    }),
    graphPaths: async () => ({
      ...base,
      paths: [{ hops: [hop(HOME, 'ports', 'P1')] }, { hops: [hop(TWIN, 'ships', 'S2')] }],
    }),
  };
  const worker = searchGraphWorker(engine);
  const bucket = { get: async () => ({ json: async () => stored.manifest }) };
  const onAsked = { run: (_path: string) => {} };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/harbor/', '') + url.search;
    if (oldServer) url.search = '';
    asked.push(path);
    const answer = await worker.fetch(
      new Request(url, init),
      { ROW_SEARCH_BUCKET: bucket as never, MANIFEST_TTL_MS: '0' },
      {},
    );
    onAsked.run(path);
    return answer;
  };
  const graph = new GraphQueryClient({ fetchImpl });
  const exact = new ExactResolveClient({ fetchImpl });
  const rows = new RowSearch(none, undefined, fetchImpl);
  const node = { dataset: 'ships', key: ['S1'] };
  return {
    asked,
    stored,
    onAsked,
    facets: (snapshot: CatalogSnapshot) =>
      rows.facets({ catalogId: 'harbor', dataset: 'ships' }, { snapshot }),
    resolve: (snapshot: CatalogSnapshot) =>
      exact.resolve(
        { catalogId: 'harbor', dataset: 'ships', indexName: 'by_name', key: 'Aurora' },
        { snapshot },
      ),
    neighbors: (snapshot: CatalogSnapshot) =>
      graph.neighbors({ catalogId: 'harbor', node }, { snapshot }),
    paths: (snapshot: CatalogSnapshot) =>
      graph.paths({ catalogId: 'harbor', start: node }, { snapshot }),
  };
}
type Harbor = ReturnType<typeof harbor>;
const KINDS = ['facets', 'resolve', 'neighbors', 'paths'] as const;
type Kind = (typeof KINDS)[number];

const refused = (work: Promise<unknown>, what: string) =>
  assert.rejects(work, { code: 'catalog_mismatch', status: 409 }, what);
/** Each kind of question is asked of a fresh client, so that no earlier answer helps it. */
async function answers(snapshot: CatalogSnapshot, make: () => Harbor, expected: readonly Kind[]) {
  for (const kind of KINDS) {
    const work = make()[kind](snapshot);
    if (expected.includes(kind)) assert.equal((await work).catalog, 'urn:test:harbor', kind);
    else await refused(work, kind);
  }
}

test('a release that rewrites only descriptions keeps every answer', async () => {
  const snapshot = release((catalog, definitions) => {
    catalog.relationships[0].meaning = 'Said better.';
    catalog.datasets[0].title = 'Ships';
    definitions.ships.properties[1].description = 'Said better.';
  });
  await answers(snapshot, () => harbor(), KINDS);
});

test('an answer is refused when a table it was read from has changed', async () => {
  const ports = release((catalog) => {
    catalog.versions[1].id = catalog.representations[1].version = 'urn:test:version:ports:2';
  });
  /* Ships alone are the same, but a path may cross ports. */
  await answers(ports, () => harbor(), ['facets', 'resolve']);
  const ships = release((catalog) => {
    catalog.versions[0].id = catalog.representations[0].version = 'urn:test:version:ships:2';
  });
  await answers(ships, () => harbor(), []);
});

test('an answer is refused when a key has changed', async () => {
  const snapshot = release((catalog) => {
    catalog.identities[0].fields = [{ path: [{ field: 'name' }] }];
  });
  await answers(snapshot, () => harbor(), []);
});

test('a graph answer is refused when a link joins other rows, or is gone', async () => {
  const changes: Record<string, (link: Json, links: Json[]) => void> = {
    'other columns': (link) => (link.source.paths = [[{ field: 'name' }]]),
    'another table': (link) => (link.target = { ...link.target, dataset: 'ships' }),
    'a new condition': (link) => (link.target.when = { field: 'port_name', equals: 'Oslo' }),
    'another way to treat blanks': (link) => (link.nulls = 'reject'),
    'another way to match': (link) => (link.match = 'casefold'),
    'no such link': (_link, links) => links.splice(0, 1),
  };
  for (const change of Object.values(changes)) {
    const snapshot = release(({ relationships }) => change(relationships[0], relationships));
    await answers(snapshot, () => harbor(), ['facets', 'resolve']);
  }
});

test('a link that the index has not seen stops graph answers, unless it was left out on purpose', async () => {
  const added = (match: string) => ({
    id: 'urn:rel:named',
    source: { dataset: 'ships', paths: [[{ field: 'name' }]] },
    target: { dataset: 'ports', paths: [[{ field: 'port_name' }]] },
    match,
    nulls: 'skip',
  });
  const snapshot = release(({ relationships }) => relationships.push(added('casefold')));
  const { id, ...link } = added('casefold');
  const knowing = (left: Json[] | undefined) => () => {
    const manifest = madeFrom();
    if (left) manifest.planes.graph!.linksLeftOut = left as never;
    else delete manifest.planes.graph!.linksLeftOut;
    return harbor(manifest);
  };
  await answers(snapshot, knowing([]), ['facets', 'resolve']);
  await answers(snapshot, knowing([{ id, link }]), KINDS);
  /* It was left out for how it matches, and now it matches another way. */
  const joins = release(({ relationships }) => relationships.push(added('equal')));
  await answers(joins, knowing([{ id, link }]), ['facets', 'resolve']);
  await answers(release(), knowing([{ id, link }]), KINDS);
  await answers(release(), knowing(undefined), ['facets', 'resolve']);
});

test('graph answers stop when a column copied into the links is withheld', async () => {
  const snapshot = release((catalog) => {
    catalog.datasets[0].withheldColumns = ['end_year'];
  });
  await answers(snapshot, () => harbor(), ['facets', 'resolve']);
  const unsaid = madeFrom();
  delete unsaid.planes.graph!.nodeTables[0]!.edgeColumns;
  await answers(release(), () => harbor(unsaid), ['facets', 'resolve']);
});

test('an answer is refused when a version is missing on either side, or proves nothing', async () => {
  const each = (change: (table: Json) => void) => () => {
    const manifest = madeFrom() as Json;
    const { search, exactKeys, graph } = manifest.planes;
    for (const table of [...search, ...exactKeys, ...graph.nodeTables]) change(table);
    return harbor(manifest as SearchGraphManifestV2);
  };
  await answers(
    release(),
    each((table) => delete table.versionId),
    [],
  );
  await answers(
    release(),
    each((table) => (table.live = true)),
    [],
  );
  await answers(
    release(),
    each((table) => delete table.live),
    [],
  );
  await answers(
    release(),
    each(() => {}),
    KINDS,
  );
  const gone = release((catalog) => {
    catalog.versions = [];
  });
  await answers(gone, () => harbor(), []);
});

test('an index that does not say how its links join answers graph questions only for its own release', async () => {
  const before = () => {
    const manifest = madeFrom();
    for (const edge of manifest.planes.graph!.edgeTypes) delete edge.link;
    return harbor(manifest);
  };
  await answers(release(), before, ['facets', 'resolve']);
  const own = release();
  own.identity.catalogSha256 = OLD;
  await answers(own, before, KINDS);
});

test('a column that the catalog now withholds stays hidden', async () => {
  const withhold = (table: number, name: string) =>
    release((catalog) => {
      catalog.datasets[table].withheldColumns = [name];
    });

  const found = await harbor().resolve(withhold(0, 'kind'));
  const [match] = found.matches as Json[];
  assert.deepEqual(match!.payload, { name: 'Aurora' });
  assert.deepEqual((found.tables as Json[])[0]!.payloadFields, ['name']);

  /* Rows are counted by the words of `notes`, so a count would tell what the hidden column holds. */
  await refused(harbor().facets(withhold(0, 'notes')), 'facets');

  const joined = withhold(0, 'port_id');
  const near = await harbor().neighbors(joined);
  assert.deepEqual(
    (near.neighbors as Json[]).map(({ edgeId }) => edgeId),
    [TWIN],
  );
  assert.equal(near.filteredWithheld, 1);
  const paths = await harbor().paths(joined);
  assert.deepEqual(
    (paths.paths as Json[]).map(({ hops }) => hops[0].edgeId),
    [TWIN],
  );

  const key = await harbor().neighbors(withhold(1, 'port_id'));
  assert.deepEqual(
    (key.neighbors as Json[]).map(({ edgeId }) => edgeId),
    [TWIN],
  );
});

test("a column's new meaning or type is read from the new catalog, never from the index", async () => {
  /* The file is the same, so its values are too. How a column may be used is the new catalog's to say. */
  const retyped = release((_catalog, definitions) => {
    definitions.ships.properties[3] = column('kind', 'object', 'Now a record.');
  });
  const found = await harbor().resolve(retyped);
  assert.deepEqual((found.matches as Json[])[0]!.payload, { name: 'Aurora' });
  await refused(harbor().facets(retyped), 'facets');

  const reworded = release((_catalog, definitions) => {
    definitions.ships.properties[3] = column('kind', 'integer', 'Now a code.');
  });
  const text = JSON.stringify([
    await harbor().facets(reworded),
    await harbor().resolve(reworded),
    await harbor().neighbors(reworded),
  ]);
  assert.match(text, /tug/);
  assert.doesNotMatch(text, /As first written|logicalType|description/);
});

test('an index replaced between the comparison and the question is refused', async () => {
  const h = harbor();
  h.onAsked.run = (path) => {
    if (path === 'capabilities?tables=1')
      h.stored.manifest = { ...madeFrom(), catalogSha256: NEXT };
  };
  await refused(h.neighbors(release()), 'neighbors');
  assert.deepEqual(h.asked, ['graph/neighbors', 'capabilities?tables=1', 'graph/neighbors']);
});

test('a comparison is kept for a while, and made again when the index changes', async () => {
  const h = harbor();
  await h.neighbors(release());
  await h.neighbors(release());
  assert.deepEqual(h.asked, [
    'graph/neighbors',
    'capabilities?tables=1',
    'graph/neighbors',
    'graph/neighbors',
  ]);
  h.stored.manifest = { ...madeFrom(), catalogSha256: NEXT };
  h.stored.manifest.planes.graph!.nodeTables[1]!.versionId = 'urn:test:version:ports:2';
  await refused(h.neighbors(release()), 'neighbors');
});

test('a search server from before this comparison is still refused', async () => {
  await answers(release(), () => harbor(madeFrom(), { oldServer: true }), []);
});

test('the index made for the catalog shown is asked once, with nothing compared', async () => {
  const h = harbor();
  const own = release();
  own.identity.catalogSha256 = OLD;
  await h.neighbors(own);
  await h.resolve(own);
  assert.deepEqual(h.asked, ['graph/neighbors', 'resolve']);
});

test('the search server says what each index was made from as the published example has it', async () => {
  const worker = searchGraphWorker({ search: async () => [] });
  const bucket = { get: async () => ({ json: async () => contract.bucket_manifest }) };
  const say = async (query: string) => {
    const request = new Request(`https://index.example/harbor/capabilities${query}`);
    const answer = await worker.fetch(request, { ROW_SEARCH_BUCKET: bucket as never }, {});
    return (await answer.json()) as Json;
  };
  assert.deepEqual((await say('?tables=1')).tables, contract.wire_examples.capabilities_tables);
  assert.equal('tables' in (await say('')), false);
});

test('a hidden node label invalidates a graph even when all edge columns remain public', async () => {
  const manifest = madeFrom();
  manifest.planes.graph!.nodeTables[1]!.label = 'port_name';
  await answers(release(), () => harbor(manifest), KINDS);
  const hidden = release((catalog) => {
    catalog.datasets[1].withheldColumns = ['port_name'];
  });
  await answers(hidden, () => harbor(manifest), ['facets', 'resolve']);
});
