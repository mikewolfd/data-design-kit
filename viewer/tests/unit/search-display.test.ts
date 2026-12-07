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
  const card = (
    source_url: string,
    redacted = false,
    text = 'A B',
    field = 'body',
    snippetUrl?: string,
    extras?: { url?: string; source_column?: string },
  ) =>
    renderToStaticMarkup(createElement(SearchHitCard, {
      datasetId: 'docs',
      hit: {
        source_url,
        ...(extras?.url !== undefined ? { url: extras.url } : {}),
        snippet: {
          field,
          text,
          redacted,
          ...(snippetUrl ? { url: snippetUrl } : {}),
          ...(extras?.source_column ? { source_column: extras.source_column } : {}),
        },
      },
    }));
  assert.match(card('https://example.org/source'), /href="https:\/\/example\.org\/source#:~:text=A%20B"/);
  assert.match(card('https://example.org/source', false, 'foo-bar'), /href="https:\/\/example\.org\/source#:~:text=foo%2Dbar"/);
  assert.match(
    card('https://example.org/source', false, 'a,b%c#d&e"f'),
    /href="https:\/\/example\.org\/source#:~:text=a%2Cb%25c%23d%26e%22f"/,
  );
  assert.doesNotMatch(card('https://example.org/source', true), /:~:text/);
  assert.match(card('https://example.org/source', true), /href="https:\/\/example\.org\/source"/);
  // Redacted snippet suppresses snippet.url so page-anchored fragment cannot leak.
  const redactedWithSnippetUrl = card('https://example.org/source', true, 'A B', 'body', 'https://example.org/source#page=9');
  assert.match(redactedWithSnippetUrl, /href="https:\/\/example\.org\/source"/);
  assert.doesNotMatch(redactedWithSnippetUrl, /#page=9|:~:text/);
  assert.doesNotMatch(card('https://example.org/source', false, 'Title', 'title'), /:~:text/);
  // source_column overrides fallback field='body' so title excerpts do not emit body text fragments.
  assert.doesNotMatch(card('https://example.org/source', false, 'Heading', 'body', undefined, { source_column: 'title' }), /:~:text/);
  assert.match(
    card('https://example.org/source#section', false, 'A B'),
    /href="https:\/\/example\.org\/source#section"/,
  );
  assert.doesNotMatch(card('https://example.org/source#section', false, 'A B'), /:~:text/);
  assert.match(
    card('https://example.org/source.pdf', false, '0938-AT81', 'body', 'https://example.org/source.pdf#page=158'),
    /href="https:\/\/example\.org\/source\.pdf#page=158"/,
  );
  // Empty or unsafe source_url falls back to a safe hit.url.
  assert.match(
    card('', false, 'A B', 'body', undefined, { url: 'https://example.org/fallback' }),
    /href="https:\/\/example\.org\/fallback#:~:text=A%20B"/,
  );
  assert.match(
    card('javascript:alert(1)', false, 'A B', 'body', undefined, { url: 'https://example.org/fallback' }),
    /href="https:\/\/example\.org\/fallback#:~:text=A%20B"/,
  );
  assert.doesNotMatch(card('javascript:alert(1)'), /Open original/);
  assert.doesNotMatch(card('data:text/html,<script>alert(1)</script>'), /Open original/);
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
  assert.doesNotMatch(html, /All indexed catalogs/);
  assert.match(html, /value="archive_" selected=""/);
  assert.match(html, /value="sibling"/);

  const multiHtml = renderToStaticMarkup(createElement(SearchPanel, {
    snapshot,
    dataset: snapshot.catalog.datasets[1]!,
    searchableCatalogs: [
      { id: 'congressional-tech', title: 'Congressional Tech' },
      { id: 'spicyentities', title: 'SpicyEntities' },
    ],
  }));
  assert.match(multiHtml, /optgroup label="Cross-catalog"/);
  assert.match(multiHtml, /value="__all_catalogs__">All indexed catalogs \(RRF\)/);
});

test('SearchHitCard renders catalog pill, RRF score chip, citation tier, and cross-catalog dataset action', () => {
  const html = renderToStaticMarkup(createElement(SearchHitCard, {
    catalogId: 'congressional-tech',
    datasetId: 'detail',
    crossCatalog: true,
    onSelectCatalogDataset: () => {},
    hit: {
      id: 'organizations:org:acme',
      collection: 'spicy_entities',
      source_id: 'organizations',
      member_key: 'org:acme',
      title: 'Acme Clean Energy LLC',
      score: '12.5',
      rrf_score: '0.0163934',
      branch_rank: 1,
      citation_rank: 0,
      citation_tier: 'defining',
      snippet: {
        text: 'Acme Clean Energy LLC federal contractor',
        field: 'canonical_name',
        source_column: 'canonical_name',
        spans: [[0, 4]],
      },
      locator: {
        catalogId: 'spicyentities',
        catalogTitle: 'SpicyEntities',
        dataset: 'organizations',
        datasetId: 'urn:spicyentities:dataset:organizations',
        primaryKey: { org_id: 'org:acme' },
        versionId: null,
      },
    },
  }));
  assert.match(html, /Catalog: SpicyEntities/);
  assert.match(html, /RRF 0\.0164/);
  assert.match(html, /Reciprocal Rank Fusion score across collections/);
  assert.doesNotMatch(html, /BM25/);
  assert.match(html, /defining/);
  assert.match(html, /org_id: <code>org:acme<\/code>/);
  assert.match(html, /Inspect record/);
  assert.match(html, /Open dataset/);
});
