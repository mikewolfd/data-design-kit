import assert from 'node:assert/strict';
import test from 'node:test';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import {
  CATALOG_INDEX_OFFERS_EXT,
  noOffers,
  readCatalogIndexOffers,
  readOffers,
} from '../../src/lib/offers';

const [view] = profile.combinedViews;
const [feed] = profile.feeds;

test('the offers of the reviewed file are read whole', () => {
  const { views, feeds } = readOffers(profile);
  assert.deepEqual([views.length, feeds.length], [1, 1]);
  assert.deepEqual(feeds[0], feed);
  assert.deepEqual(views[0].sources, view.sources);
  assert.equal(views[0].link, view.link);
});

test('an offer that can’t be trusted is left out, and the rest stay', () => {
  assert.deepEqual(readOffers(undefined), noOffers);
  assert.deepEqual(readOffers({ combinedViews: 'x', feeds: { a: 1 } }), noOffers);
  const links = [
    'javascript:alert({id})',
    'http://a.example/{id}',
    'https://{id}.example/',
    'https://a.example/',
  ];
  const views = [
    ...links.map((link) => ({ ...view, link })),
    { ...view, id: '../other' },
    { ...view, sources: view.sources.slice(1) },
    { ...view, words: { group: 'x' } },
    view,
  ];
  const origins = ['*', 'null', 'http://a.example', 'https://a.example/', 'https://*.example'];
  const feeds = [...origins.map((origin) => ({ ...feed, origin })), { ...feed, tables: [] }, feed];
  const read = readOffers({ combinedViews: views, feeds });
  assert.deepEqual([read.views.length, read.feeds.length], [1, 1]);
});

test('a row search is asked only at an https address with a path, or on this computer', () => {
  const at = (url: unknown) =>
    readOffers({ rowSearch: [{ catalog: 'a', url, tables: [] }] }).rowSearch;
  for (const url of ['https://rows.example/a', 'http://localhost:8787/a'])
    assert.deepEqual(at(url), [{ catalog: 'a', url }]);
  for (const url of [
    undefined,
    'https://rows.example',
    'http://rows.example/a',
    'http://localhost.rows.example/a',
    'https://user@rows.example/a',
    'https://rows.example/a?b=c',
  ])
    assert.deepEqual(at(url), []);
});

test('readCatalogIndexOffers reads self-declared catalog offers and rejects foreign or unsafe entries', () => {
  const catalog = {
    id: 'urn:example:sea',
    extensions: {
      [CATALOG_INDEX_OFFERS_EXT]: {
        rowSearch: {
          url: 'https://rows.example/sea',
          schemaVersion: 'ddk-search-graph-v2',
          capabilities: ['sparse', 'facets'],
          tables: [{ dataset: 'ships', title: 'name', text: ['note'], facets: ['flag'] }],
        },
        exactKeyIndex: {
          catalog: 'urn:example:sea',
          url: 'https://rows.example/sea',
          tables: [
            {
              dataset: 'ships',
              lookupIndexes: [
                { name: 'by_id', fields: ['id'], keyEncoding: 'raw', cardinality: 'one-to-one' },
              ],
            },
          ],
        },
      },
    },
  };
  const offers = readCatalogIndexOffers(catalog, 'sea');
  assert.equal(offers.rowSearch?.catalog, 'sea');
  assert.equal(offers.rowSearch?.url, 'https://rows.example/sea');
  assert.equal(offers.exactKeyIndex?.catalog, 'sea');

  const foreign = {
    id: 'urn:example:sea',
    extensions: {
      [CATALOG_INDEX_OFFERS_EXT]: {
        rowSearch: { catalog: 'other', url: 'https://rows.example/other', tables: [] },
        exactKeyIndex: { url: 'http://rows.example/sea', tables: [] },
      },
    },
  };
  assert.deepEqual(readCatalogIndexOffers(foreign, 'sea'), {});
  assert.deepEqual(
    readCatalogIndexOffers({ extensions: { [CATALOG_INDEX_OFFERS_EXT]: [] } }, 'sea'),
    {},
  );

  // Internal graph nodeTable catalog must match the enclosing offer catalog.
  const mismatchedNode = readOffers({
    graphIndex: [
      {
        catalog: 'sea',
        url: 'https://rows.example/sea',
        schemaVersion: 'ddk-graph-index-v1',
        nodeTables: [
          { nodeIndex: 0, external: false, catalog: 'other', dataset: 'ships', key: ['id'] },
        ],
        edgeTypes: [],
      },
    ],
  });
  assert.deepEqual(mismatchedNode.graphIndex, []);
});
