import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CatalogSnapshot } from '../../src/domain/types';
import { titleOf } from '../../src/lib/display';

test('ddk-rqwn: verbose multi-clause dataset titles shorten cleanly for headings and version labels', () => {
  const verbose = {
    id: 'urn:ct:dataset:detail',
    alias: 'detail',
    title:
      'The keyed document table: one row per document with its stable link_key, files and every list field; list is its no-ID browser projection',
  } as CatalogSnapshot['catalog']['datasets'][number];
  assert.equal(titleOf(verbose), 'The keyed document table');

  const noColonLong = {
    id: 'urn:ct:dataset:hearing_records',
    alias: 'hearing_records',
    title:
      'Every published committee hearing record across the archive with provenance metadata and captured files attached to the row',
  } as CatalogSnapshot['catalog']['datasets'][number];
  assert.equal(titleOf(noColonLong), 'Hearing records');

  const concise = {
    id: 'urn:ct:dataset:bills',
    alias: 'bills',
    title: 'Congressional bills',
  } as CatalogSnapshot['catalog']['datasets'][number];
  assert.equal(titleOf(concise), 'Congressional bills');
});
