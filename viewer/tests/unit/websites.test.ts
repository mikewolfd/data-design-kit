import assert from 'node:assert/strict';
import test from 'node:test';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import { catalogText, startText } from '../../src/lib/screens/assistant';
import type { CompactCatalog } from '../../src/lib/screens/compact';
import { describedBy, readWebsites, siteName } from '../../src/lib/websites';

const url = 'https://tides.example/';

test('the websites of the reviewed file are read whole', () => {
  assert.deepEqual(Object.fromEntries(readWebsites(profile.websites)), profile.websites);
});

test('a website that can’t be trusted is left out, and a bad logo only loses the logo', () => {
  for (const value of [undefined, [], 'x']) assert.equal(readWebsites(value).size, 0);
  const read = readWebsites({
    script: { url: 'javascript:alert(1)', title: 'x' },
    insecure: { url: 'http://tides.example/', title: 'x' },
    disguised: { url: 'https://known.example@tides.example/', title: 'x' },
    unnamed: { url },
    long: { url, title: 'x'.repeat(101) },
    tides: { url, title: 'Tides', description: 1, logo: 'data:image/svg+xml,x', other: 'x' },
  });
  assert.deepEqual(Object.fromEntries(read), { tides: { url, title: 'Tides' } });
});

test('a name in a description links to its own site, and only to a safe address', () => {
  assert.deepEqual(
    describedBy('By [Harbor Club](https://harbor.example/) and [x](javascript:y).'),
    [
      { text: 'By ' },
      { text: 'Harbor Club', href: 'https://harbor.example/' },
      { text: ' and ' },
      { text: 'x' },
      { text: '.' },
    ],
  );
  assert.deepEqual(describedBy('When the sea [mostly] comes in.'), [
    { text: 'When the sea [mostly] comes in.' },
  ]);
});

test('a website goes by its short name', () => {
  const named = (address: string) => siteName({ url: address, title: 'x' });
  assert.equal(named('https://www.tides.example/'), 'tides.example');
  assert.equal(named('https://tides.example/charts/'), 'tides.example/charts');
});

test('an assistant is told a catalog’s website, and nothing where none is stated', () => {
  const catalog = { id: 'tides', title: 'Tides', entries: [], example: false };
  const site = { url, title: 'Tide tables', description: 'When the sea comes in.' };
  const said = `Its public website: Tide tables, ${url}. What it offers: When the sea comes in.`;
  const pages = (item: unknown) => [
    startText('https://data.example', 'Data', [item as CompactCatalog], []),
    catalogText('https://data.example', item as CompactCatalog, 0),
  ];
  for (const text of pages({ ...catalog, website: site })) assert.ok(text.includes(said));
  for (const text of pages(catalog)) assert.doesNotMatch(text, /public website/);
});
