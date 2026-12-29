import assert from 'node:assert/strict';
import test from 'node:test';
import type { CatalogSnapshot } from '../../src/domain/types';
import {
  buildFanoutTable,
  humanizeEdgeId,
  nodeRefFromStop,
  parseDirectKey,
  pathReceipt,
  pathToStrandNodes,
  pathToTrailStops,
  pickExpansionFrontiers,
  sameNodeRef,
  scoreInsightPath,
  selectDiverseInsightPaths,
  stitchWavePaths,
  stopFromGraphNode,
  worthShowing,
  targetFromSearchHit,
  type GraphPathEntry,
} from '../../src/lib/screens/row-paths';
import type { RowGraphMetadata } from '../../src/lib/screens/row-source';
import { disclosedGraphMetadata, GraphQueryClient } from '../../src/server/graph-query';
import { ASSEMBLY } from '../../src/server/shared';

const GRAPH: RowGraphMetadata = {
  maxHops: 6,
  datasets: {
    videos: { title: 'Videos', keys: ['video_id'] },
    channels: { title: 'Channels', keys: ['channel_id'] },
    people: { title: 'People', keys: ['person_id'] },
    witnesses: { title: 'Witnesses', keys: ['hearing_id', 'witness_id'] },
  },
  edges: {
    'urn:ct:relationship:video_channel': 'published on channel',
  },
};

test('nodeRefFromStop converts string, integer, and ExactNumber primary keys and rejects missing parts', () => {
  assert.deepEqual(
    nodeRefFromStop(
      {
        place: { catalog: 'ct', dataset: 'videos' },
        where: { video_id: 'youtube:--AJnOU0Rds' },
      },
      ['video_id'],
    ),
    { dataset: 'videos', key: ['youtube:--AJnOU0Rds'] },
  );

  assert.deepEqual(
    nodeRefFromStop(
      {
        place: { catalog: 'ct', dataset: 'witnesses' },
        where: { hearing_id: { $number: '42' }, witness_id: 'w-9' },
      },
      ['hearing_id', 'witness_id'],
    ),
    { dataset: 'witnesses', key: [42, 'w-9'] },
  );

  assert.equal(
    nodeRefFromStop(
      {
        place: { catalog: 'ct', dataset: 'videos' },
        where: { other_col: 'abc' },
      },
      ['video_id'],
    ),
    undefined,
  );
  assert.equal(
    nodeRefFromStop({ place: { catalog: 'ct', dataset: 'videos' }, where: { video_id: '' } }, [
      'video_id',
    ]),
    undefined,
  );
});

test('targetFromSearchHit extracts disclosed targets and rejects other catalogs or withheld datasets', () => {
  const hit = targetFromSearchHit(
    {
      title: 'Oversight Hearing Witness',
      snippet: { text: 'Testified on federal IT' },
      locator: {
        catalogId: 'ct',
        dataset: 'witnesses',
        primaryKey: { hearing_id: 101, witness_id: 'w-7' },
      },
    },
    'ct',
    GRAPH,
  );
  assert.deepEqual(hit, {
    node: { dataset: 'witnesses', key: [101, 'w-7'] },
    title: 'Oversight Hearing Witness',
    datasetTitle: 'Witnesses',
    snippet: 'Testified on federal IT',
  });

  // Wrong catalog rejected
  assert.equal(
    targetFromSearchHit(
      {
        title: 'Other',
        locator: { catalogId: 'refspec', dataset: 'videos', primaryKey: { video_id: 'v1' } },
      },
      'ct',
      GRAPH,
    ),
    undefined,
  );

  // Undisclosed dataset absent from graph metadata rejected
  assert.equal(
    targetFromSearchHit(
      {
        title: 'Secret',
        locator: { catalogId: 'ct', dataset: 'private_notes', primaryKey: { id: 'p1' } },
      },
      'ct',
      GRAPH,
    ),
    undefined,
  );
});

test('parseDirectKey enforces single and composite key arity', () => {
  assert.deepEqual(parseDirectKey('  youtube:abc,def  ', 1), ['youtube:abc,def']);
  assert.deepEqual(parseDirectKey('h-1, w-2', 2), ['h-1', 'w-2']);
  assert.equal(parseDirectKey('only-one', 2), undefined);
  assert.equal(parseDirectKey('h-1, ', 2), undefined);
  assert.equal(parseDirectKey('   ', 1), undefined);
});

test('humanizeEdgeId prefers catalog label and falls back to plain words from URN tail', () => {
  assert.equal(
    humanizeEdgeId('urn:ct:relationship:video_channel', GRAPH.edges),
    'published on channel',
  );
  assert.equal(humanizeEdgeId('urn:ct:relationship:channel_person', GRAPH.edges), 'channel person');
});

test('pathToStrandNodes and pathToTrailStops build 6-hop local strands and block external stubs from panes', () => {
  const startStop = {
    place: { catalog: 'ct', dataset: 'videos' },
    where: { video_id: 'v0' },
  };
  const sixHopLocal: GraphPathEntry = {
    hops: [
      {
        edgeId: 'urn:ct:relationship:video_channel',
        direction: 'out',
        target: { dataset: 'channels', key: ['c1'], external: false },
        startYear: 2021,
        endYear: 2024,
      },
      {
        edgeId: 'urn:ct:relationship:channel_person',
        direction: 'out',
        target: { dataset: 'people', key: ['p1'], external: false },
      },
      {
        edgeId: 'urn:ct:relationship:person_witness',
        direction: 'in',
        target: { dataset: 'witnesses', key: ['h1', 'w1'], external: false },
      },
      {
        edgeId: 'urn:ct:relationship:witness_person',
        direction: 'out',
        target: { dataset: 'people', key: ['p2'], external: false },
      },
      {
        edgeId: 'urn:ct:relationship:person_channel',
        direction: 'in',
        target: { dataset: 'channels', key: ['c2'], external: false },
      },
      {
        edgeId: 'urn:ct:relationship:video_channel',
        direction: 'in',
        target: { dataset: 'videos', key: ['v6'], external: false },
      },
    ],
  };

  const strand = pathToStrandNodes({
    catalog: 'ct',
    startStop,
    startTitle: 'Opening Video',
    startDatasetTitle: 'Videos',
    targetTitle: 'Target Video',
    targetNode: { dataset: 'videos', key: ['v6'] },
    path: sixHopLocal,
    graph: GRAPH,
  });
  assert.equal(strand.length, 7);
  assert.equal(strand[0]?.here, true);
  assert.equal(strand[1]?.tie, 'published on channel (2021–2024)');
  assert.equal(strand[1]?.kind, 'Channels');
  assert.equal(strand[6]?.title, 'Target Video');
  assert.equal(strand[6]?.says, 'v6');
  assert.ok(strand[6]?.href?.includes('/table?'));

  const trail = pathToTrailStops('ct', startStop, sixHopLocal, GRAPH.datasets);
  assert.ok(trail);
  assert.equal(trail.length, 7);
  assert.deepEqual(trail[3]?.where, { hearing_id: 'h1', witness_id: 'w1' });
  assert.equal(
    sameNodeRef({ dataset: 'videos', key: ['v6'] }, { dataset: 'videos', key: ['v6'] }),
    true,
  );

  // External stub cannot become a local pane stop and marks stop: true in Strand
  const withExternal: GraphPathEntry = {
    hops: [
      {
        edgeId: 'urn:ct:relationship:external_org',
        direction: 'out',
        target: {
          dataset: 'organizations',
          key: ['Q12345'],
          external: true,
          externalCatalog: 'wikidata',
        },
      },
    ],
  };
  assert.equal(stopFromGraphNode('ct', withExternal.hops[0]!.target, GRAPH.datasets), undefined);
  assert.equal(pathToTrailStops('ct', startStop, withExternal, GRAPH.datasets), undefined);
  const extStrand = pathToStrandNodes({
    catalog: 'ct',
    startStop,
    startTitle: 'Opening Video',
    startDatasetTitle: 'Videos',
    path: withExternal,
    graph: GRAPH,
  });
  assert.equal(extStrand[1]?.stop, true);
  assert.equal(extStrand[1]?.href, undefined);
  assert.equal(extStrand[1]?.says, 'External record');
});

test('disclosedGraphMetadata omits withheld datasets and GraphQueryClient.supportsCatalog respects graphIndexUrl', () => {
  const snapshot = {
    id: 'ct',
    audience: 'public',
    catalog: {
      id: 'ct',
      title: 'Congressional Tech',
      datasets: [
        { id: 'urn:ds:public', alias: 'people', title: 'People', representations: [] },
        {
          id: 'urn:ds:secret',
          alias: 'private_audit',
          title: 'Private Audit',
          disclosure: 'withheld',
          representations: [],
        },
      ],
      identities: [
        {
          id: 'id-people',
          dataset: 'people',
          kind: 'key',
          fields: [{ path: [{ field: 'person_id' }] }],
        },
        {
          id: 'id-secret',
          dataset: 'private_audit',
          kind: 'key',
          fields: [{ path: [{ field: 'audit_id' }] }],
        },
      ],
      relationships: [
        {
          id: 'urn:ct:rel:mentions',
          meaning: 'Mentions person; null is allowed.',
          source: { dataset: 'people', paths: [] },
          target: { dataset: 'people', paths: [] },
          match: 'exact',
          cardinality: 'many_to_many',
          scope: 'catalog',
          resolution: 'resolved',
          nulls: 'exclude',
        },
        {
          id: 'urn:ct:rel:secret_link',
          meaning: 'Links to private audit.',
          source: { dataset: 'people', paths: [] },
          target: { dataset: 'private_audit', paths: [] },
          match: 'exact',
          cardinality: 'many_to_many',
          scope: 'catalog',
          resolution: 'resolved',
          nulls: 'exclude',
        },
      ],
      products: [],
      extensions: {
        [ASSEMBLY]: {
          disclosedDefinitionPaths: {
            people: [[{ field: 'person_id' }]],
          },
        },
      },
    },
    definitions: {
      people: { properties: [{ name: 'person_id', logicalType: 'string' }] },
      private_audit: { properties: [{ name: 'audit_id', logicalType: 'string' }] },
    },
    graphIndexUrl: 'https://ddk-row-search.example/congressional-tech',
  } as unknown as CatalogSnapshot;

  const meta = disclosedGraphMetadata({
    ...snapshot,
    identity: {
      catalogSha256: 'd'.repeat(64),
      lockSha256: 'e'.repeat(64),
      reportSha256: 'f'.repeat(64),
    },
  });
  assert.equal(meta.catalogSha256, 'd'.repeat(64));
  assert.equal(meta.maxHops, 6);
  assert.deepEqual(Object.keys(meta.datasets), ['people']);
  assert.deepEqual(meta.datasets.people, { title: 'People', keys: ['person_id'] });
  assert.equal(meta.edges['urn:ct:rel:mentions'], 'Mentions person');
  assert.equal(meta.edges['urn:ct:rel:secret_link'], undefined);

  const configured = new GraphQueryClient({ service: { fetch: async () => new Response() } });
  assert.equal(configured.supportsCatalog(snapshot), true);
  assert.equal(configured.supportsCatalog({ ...snapshot, graphIndexUrl: undefined }), false);
});

test('scoreInsightPath and selectDiverseInsightPaths rank rare cross-dataset bridges above sibling echoes and redundant prefixes', () => {
  const bridge2: GraphPathEntry = {
    hops: [
      {
        edgeId: 'urn:ct:video_channel',
        direction: 'out',
        target: { dataset: 'channels', key: ['c1'] },
        weight: 1,
      },
      {
        edgeId: 'urn:ct:channel_committee',
        direction: 'out',
        target: { dataset: 'committees', key: ['cm1'] },
        weight: 1,
      },
    ],
    score: 1,
  };
  const bridge3: GraphPathEntry = {
    hops: [
      ...bridge2.hops,
      {
        edgeId: 'urn:ct:committee_roster',
        direction: 'out',
        target: { dataset: 'rosters', key: ['114'] },
        weight: 1,
      },
    ],
    score: 1,
  };
  const weightedExternal: GraphPathEntry = {
    hops: [
      {
        edgeId: 'urn:ct:video_channel',
        direction: 'out',
        target: { dataset: 'channels', key: ['c1'] },
        weight: 2,
      },
      {
        edgeId: 'urn:ct:channel_ext',
        direction: 'out',
        target: { dataset: 'orgs', key: ['Q42'], external: true, externalCatalog: 'wikidata' },
        weight: 2,
      },
    ],
    score: 2,
  };
  // 15 noisy sibling videos on the same channel
  const echoes: GraphPathEntry[] = Array.from({ length: 15 }, (_, i) => ({
    hops: [
      {
        edgeId: 'urn:ct:video_channel',
        direction: 'out',
        target: { dataset: 'channels', key: ['c1'] },
        weight: 1,
      },
      {
        edgeId: 'urn:ct:video_channel',
        direction: 'in',
        target: { dataset: 'videos', key: [`v-${i}`] },
        weight: 1,
      },
    ],
    score: 1,
  }));

  const all = [bridge2, bridge3, weightedExternal, ...echoes];
  const fanout = buildFanoutTable('videos', all);
  const sBridge3 = scoreInsightPath('videos', bridge3, fanout);
  const sEcho = scoreInsightPath('videos', echoes[0]!, fanout);
  assert.ok(
    sBridge3.weight > sEcho.weight * 5,
    `expected bridge (${sBridge3.weight}) >> echo (${sEcho.weight})`,
  );
  assert.match(sBridge3.reason, /goes through 4 datasets/);

  const top = selectDiverseInsightPaths('videos', all, fanout, 3);
  assert.equal(top.length, 3);
  // Top 2 must be weightedExternal and bridge3 (never sibling echoes!), and bridge2 prefix is suppressed below distinct destinations
  const topEnds = top.slice(0, 2).map((item) => item.path.hops.at(-1)!.target.dataset);
  assert.ok(topEnds.includes('orgs'));
  assert.ok(topEnds.includes('rosters'));
  assert.ok(!topEnds.includes('videos'));
});

test('stitchWavePaths and pickExpansionFrontiers expand cycle-free up to maxHops', () => {
  const start = { dataset: 'organizations', key: ['org-1'] };
  const prefix: GraphPathEntry = {
    hops: [
      { edgeId: 'e1', direction: 'in', target: { dataset: 'witness-orgs', key: ['wo-1'] } },
      { edgeId: 'e2', direction: 'out', target: { dataset: 'witnesses', key: ['w-1'] } },
    ],
    score: 1.5,
  };
  const fanout = buildFanoutTable('organizations', [prefix]);
  const frontiers = pickExpansionFrontiers(
    'organizations',
    [prefix],
    fanout,
    new Set(['organizations']),
    2,
    2,
  );
  assert.equal(frontiers.length, 1);

  const stitched = stitchWavePaths(
    start,
    prefix,
    [
      // Cycle back to start -> rejected
      {
        hops: [
          { edgeId: 'e3', direction: 'out', target: { dataset: 'organizations', key: ['org-1'] } },
        ],
      },
      // Cycle back to prefix hop -> rejected
      {
        hops: [
          { edgeId: 'e3', direction: 'in', target: { dataset: 'witness-orgs', key: ['wo-1'] } },
        ],
      },
      // Valid 2-hop extension -> 4 hops total
      {
        hops: [
          { edgeId: 'e3', direction: 'out', target: { dataset: 'meetings', key: ['m-1'] } },
          { edgeId: 'e4', direction: 'out', target: { dataset: 'recordings', key: ['r-1'] } },
        ],
        score: 2,
      },
    ],
    4,
  );
  assert.equal(stitched.length, 1);
  assert.equal(stitched[0]!.hops.length, 4);
  assert.equal(stitched[0]!.score, 3);

  // Exceeding maxHops=3 is dropped
  assert.equal(
    stitchWavePaths(
      start,
      prefix,
      stitched.map((p) => ({ hops: p.hops.slice(2) })),
      3,
    ).length,
    0,
  );
});

test('a list of single links is not worth showing, and one longer path makes it so', () => {
  const ranked = (...lengths: number[]) =>
    lengths.map((length, at) => ({
      path: {
        hops: Array.from({ length }, (_, step) => ({
          edgeId: 'urn:x:sponsor',
          direction: 'out' as const,
          target: { dataset: 'bills', key: [`${at}-${step}`] },
        })),
      },
      weight: 1,
      uniqueDatasets: 2,
      reason: '',
    }));
  assert.deepEqual(worthShowing(ranked(1, 1, 1)), []);
  assert.equal(worthShowing(ranked(1, 2)).length, 2);
});

test('a receipt cites exact keys and reported states, without row data or arbitrary worker fields', () => {
  const pin = '01234567'.repeat(8);
  const start = { dataset: 'points', key: ['A', 0], privateNote: 'not for export' };
  const state = {
    current: false,
    asserted: true,
    assumedOpen: false,
    privateNote: 'not for export',
  };
  const path: GraphPathEntry = {
    hops: [
      {
        edgeId: 'first',
        direction: 'in',
        target: { dataset: 'places', key: ['001', 1] },
        edgeState: state,
      },
      {
        edgeId: 'second',
        direction: 'out',
        target: { dataset: 'routes', key: ['end'] },
        edgeState: { assumedOpen: true, conflict: true },
      },
      {
        edgeId: 'third',
        direction: 'out',
        target: {
          dataset: 'areas',
          key: ['x`\n# title'],
          external: true,
          externalCatalog: 'outside',
        },
      },
    ],
  };
  const receipt = pathReceipt('atlas', pin, start, path);
  assert.ok(receipt.includes('Catalog snapshot SHA-256: `' + pin + '`'));
  assert.match(receipt, /Start.*points.*\["A",0\]/);
  assert.match(
    receipt,
    /1\. .*first.*in.*places.*\["001",1\].*asserted=true.*current=false.*assumedOpen=false/,
  );
  assert.match(
    receipt,
    /2\. .*second.*routes.*end.*asserted=unknown.*current=unknown.*assumedOpen=true.*conflict=true/,
  );
  assert.match(receipt, /3\. .*third.*outside.*areas.*assumedOpen=unknown/);
  assert.doesNotMatch(receipt, /privateNote|not for export|\n# title|x`/);
  assert.match(pathReceipt('atlas', 'invalid', start, path), /Catalog snapshot SHA-256: unknown/);
});
