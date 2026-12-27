import assert from 'node:assert/strict';
import test from 'node:test';
import type { CatalogSnapshot } from '../../src/domain/types';
import { openTables } from '../../src/server/open-tables';
import { validateRemoteParquetUrl } from '../../src/server/hyparquet-shards';

/** Each is an address inside a private network, however it is written. */
const inside = [
  '10.0.0.1',
  '169.254.169.254',
  '100.64.0.1',
  '0.0.0.0',
  '[::ffff:169.254.169.254]',
  '[::ffff:10.0.0.1]',
  '[::ffff:172.16.0.1]',
  '[::ffff:192.168.1.1]',
  '[::ffff:100.64.0.1]',
  '[::ffff:0.0.0.0]',
  '[::ffff:127.0.0.2]',
  '[::10.0.0.1]',
  '[64:ff9b::10.0.0.1]',
  '[2002:a00:1::]',
  '[::]',
  '[::1]',
  '[fd00::1]',
  '[fe80::1]',
  '127.0.0.9',
  'localhost',
  'localhost.',
  'metadata.google.internal.',
];
const outside = ['8.8.8.8', '172.32.0.1', '[::ffff:8.8.8.8]', '[2606:4700::1]', 'fd00.example'];

const tableAt = (host: string) =>
  ({
    catalog: {
      datasets: [{ id: 'urn:d', alias: 'd' }],
      versions: [{ id: 'v', dataset: 'urn:d' }],
      representations: [
        { id: 'r', version: 'v', availability: 'available', location: `https://${host}/a.parquet` },
      ],
    },
  }) as unknown as CatalogSnapshot;
const bindings = { d: { datasetId: 'urn:d', versionId: 'v', representationId: 'r' } };

test('no way of writing a private address gets a file read from it', () => {
  for (const host of inside) {
    const url = `https://${host}/a.parquet`;
    assert.throws(() => validateRemoteParquetUrl(url), { code: 'remote_url' }, host);
    assert.throws(() => openTables(tableAt(host), bindings), { code: 'not_open' }, host);
  }
  for (const host of outside) {
    assert.doesNotThrow(() => validateRemoteParquetUrl(`https://${host}/a.parquet`), host);
    assert.equal(openTables(tableAt(host), bindings).length, 1, host);
  }
});
