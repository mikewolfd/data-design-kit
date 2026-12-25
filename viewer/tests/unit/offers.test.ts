import assert from 'node:assert/strict';
import test from 'node:test';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import { noOffers, readOffers } from '../../src/lib/offers';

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
