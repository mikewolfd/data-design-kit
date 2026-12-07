import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { resolve } from 'node:path';
import { SearchHitCard, SearchPanel } from '../../src/components/SearchPanel';
import { DataPanel } from '../../src/components/DataPanel';
import { CatalogStore } from '../../src/server/catalog-store';
import { fixturePins } from '../../src/server/fixture-pins';

test('search cards render native spans, legacy highlights, and finite string or numeric scores', () => {
  const html = renderToStaticMarkup(createElement(SearchHitCard, {
    catalogId: 'congressional-tech',
    datasetId: 'example',
    hit: {
      id: 'archive-documents:cd20111245824d59',
      title: 'Search result',
      publication_date: '2023-03-09',
      score: '8.75',
      snippet: {
        text: '\uf0b7 Clean water',
        source_column: 'body',
        page: 3,
        page_end: 4,
        spans: [{ start: 2, end: 7 }],
        highlights: [[8, 13]],
      },
      locator: {
        catalogId: 'congressional-tech',
        dataset: 'detail',
        primaryKey: { link_key: 'cd20111245824d59' },
      },
    },
  }));
  assert.match(html, /• <mark>Clean<\/mark> <mark>water<\/mark>/);
  assert.doesNotMatch(html, /\uf0b7/);
  assert.match(html, /BM25 8\.75/);
  assert.match(html, /Pages 3–4/);
  assert.match(html, /2023-03-09/);
  assert.match(html, /Field: body/);
  assert.match(html, /Inspect record/);
  assert.match(html, /link_key: <code>cd20111245824d59<\/code>/);
  assert.doesNotMatch(html, /\{&quot;link_key&quot;/);
  for (const value of ['', 'Infinity', 'NaN', NaN, Infinity]) {
    assert.doesNotMatch(renderToStaticMarkup(createElement(SearchHitCard, {
      datasetId: 'example', hit: { score: value },
    })), /BM25/);
  }
  assert.match(renderToStaticMarkup(createElement(SearchHitCard, {
    datasetId: 'example', hit: { score: 0 },
  })), /BM25 0\.00/);
});

test('search cards open a disclosed original and identify the body excerpt', () => {
  const card = (source_url: string, redacted = false, text = 'A B', field = 'body', snippetUrl?: string) =>
    renderToStaticMarkup(createElement(SearchHitCard, {
      datasetId: 'docs',
      hit: {
        source_url,
        snippet: { field, text, redacted, ...(snippetUrl ? { url: snippetUrl } : {}) },
      },
    }));
  assert.match(card('https://example.org/source'), /href="https:\/\/example\.org\/source#:~:text=A%20B"/);
  assert.match(card('https://example.org/source', false, 'foo-bar'), /href="https:\/\/example\.org\/source#:~:text=foo%2Dbar"/);
  assert.doesNotMatch(card('https://example.org/source', true), /:~:text/);
  assert.match(card('https://example.org/source', true), /href="https:\/\/example\.org\/source"/);
  assert.doesNotMatch(card('https://example.org/source', false, 'Title', 'title'), /:~:text/);
  assert.match(
    card('https://example.org/source.pdf', false, '0938-AT81', 'body', 'https://example.org/source.pdf#page=158'),
    /href="https:\/\/example\.org\/source\.pdf#page=158"/,
  );
  assert.doesNotMatch(card('javascript:alert(1)'), /Open original/);
});

test('DataPanel presents only supported starter presets for its reader', async () => {
  const pin = fixturePins.find((item) => item.id === 'watershed')!;
  const snap = structuredClone(await new CatalogStore([
    { ...pin, mode: 'fixture', directory: resolve('fixtures/watershed') },
  ]).snapshot(pin.id));
  const dataset = snap.catalog.datasets[0]!;
  const version = snap.catalog.versions.find((item) => item.dataset === dataset.alias)!;
  const assembly = snap.catalog.extensions!['urn:ddk:catalog:assembly'] as Record<string, unknown>;
  assembly.projectExtensions = [{
    project: snap.catalog.project,
    namespace: '',
    extensions: {
      'urn:ddk:read-presets': [
        { id: 'plain', dataset: dataset.alias, title: 'Plain starter', limit: 5 },
        { id: 'structured', dataset: dataset.alias, title: 'Structured starter', columns: ['code'] },
      ],
    },
  }];
  delete snap.capabilities.structuredRead;
  const generic = renderToStaticMarkup(createElement(DataPanel, { snapshot: snap, dataset, version }));
  assert.match(generic, /Plain starter/);
  assert.doesNotMatch(generic, /Structured starter/);
  snap.capabilities.structuredRead = true;
  assert.match(renderToStaticMarkup(createElement(DataPanel, { snapshot: snap, dataset, version })), /Structured starter/);
});


test('SearchPanel defaults to a mapped source and hides an unscoped option for multiple sources', async () => {
  const pin = fixturePins.find((item) => item.id === 'watershed')!;
  const snapshot = structuredClone(await new CatalogStore([
    { ...pin, mode: 'fixture', directory: resolve('fixtures/watershed') },
  ]).snapshot(pin.id));
  snapshot.capabilities.search = true;
  snapshot.searchSourceMap = { archive_: { dataset: 'observations' }, sibling: { dataset: 'observations' } };
  const html = renderToStaticMarkup(createElement(SearchPanel, { snapshot, dataset: snapshot.catalog.datasets[1]! }));
  assert.doesNotMatch(html, /All indexed datasets/);
  assert.match(html, /value="archive_" selected=""/);
  assert.match(html, /value="sibling"/);
});
