import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import type { CatalogSnapshot } from '../../src/domain/types';
import { offersFilings, readFilings } from '../../src/server/fcc-filings';
import { openIndex, type IndexedSource } from '../../src/server/indexed-view';
import type { ObjectByteStorePort } from '../../src/server/ports';
import { ASSEMBLY } from '../../src/server/shared';

const digest = 'a'.repeat(64);
const signal = new AbortController().signal;

function fixture() {
  const sources: Record<string, IndexedSource> = {};
  const snapshots: Record<string, CatalogSnapshot> = {};
  for (const id of ['spicygov', 'spicyregs'] as const) {
    const pin = profile.catalogs[id];
    const paths = {
      'fcc-proceedings': ['name', 'id_proceeding'].map((field) => [{ field }]),
      'fcc-filings': [
        ...['id_submission', 'date_received', 'submission_type', 'proceeding_names_json'].map(
          (field) => [{ field }],
        ),
        ...['name', 'id_proceeding'].map((field) => [
          { field: 'proceedings' },
          { each: true },
          { field },
        ]),
      ],
    };
    const catalog: any = {
      id: pin.id,
      audience: 'public',
      datasets: [],
      versions: [],
      representations: [],
      extensions: { [ASSEMBLY]: { disclosedDefinitionPaths: paths } },
      releases: [{ id: 'release', membership: 'complete', members: [] }],
    };
    for (const alias of Object.keys(paths)) {
      const binding = {
        datasetId: alias,
        versionId: alias + '-v',
        representationId: alias + '-file',
        releaseId: 'release',
      };
      const location = 'https://example.org/' + id + '/' + alias + '.parquet';
      const mode = id === 'spicygov' ? { sha256: digest } : { sourceMode: 'live_external' };
      sources[id + '/' + alias] = {
        binding,
        location,
        catalogSha256: digest,
        ...(id === 'spicygov' ? { sha256: digest } : { etag: '"live"', byteSize: 42 }),
      };
      catalog.datasets.push({ id: alias, alias });
      catalog.versions.push({
        id: binding.versionId,
        dataset: alias,
        retention: 'present',
        reference: { value: { location, ...mode } },
      });
      catalog.releases[0].members.push(binding.versionId);
      catalog.representations.push({
        id: binding.representationId,
        version: binding.versionId,
        mediaType: 'application/vnd.apache.parquet',
        availability: 'available',
        location,
        ...mode,
      });
    }
    snapshots[id] = {
      id,
      mode: 'application',
      audience: 'public',
      identity: { catalogSha256: digest, lockSha256: pin.lockSha256 },
      capabilities: { read: true },
      catalog,
    } as CatalogSnapshot;
  }

  // Exercise the Python writer and the actual Parquet range reader together.
  const data = execFileSync(
    process.env.DDK_TEST_PYTHON || '../.venv/bin/python',
    [
      '-c',
      `
import json, sys, tempfile, base64
from types import SimpleNamespace
from pathlib import Path
import pyarrow as pa
from ddk.indexed_view import _bytes, _sha, _write
sources = json.load(sys.stdin)
pairs = [('00-1',str(i)) for i in range(11)] + [('00-2','next')]
view = SimpleNamespace(schema=pa.schema([('proceeding',pa.string()),('id_submission',pa.string())]),
                       rows=lambda *_: iter(pairs))
with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp) / 'index.parquet'
    index = _write(path,view,{},Path(tmp))
    index.update(view='fcc-filings',recipe='fcc-filings-v1',sources=sources,digests={k:'a'*64 for k in sources})
    print(json.dumps(dict(schema_version='ddk-range-index-v1',index=index,version=_sha(_bytes(index)))))
    print(base64.b64encode(path.read_bytes()).decode())
`,
    ],
    {
      input: JSON.stringify(sources),
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: '../src' },
    },
  ).split('\n');
  const manifest = Buffer.from(data[0]);
  const file = Buffer.from(data[1], 'base64');
  const store: ObjectByteStorePort = {
    async head(k) {
      return { size: k.endsWith('.json') ? manifest.length : file.length, etag: 'pin' };
    },
    async getBytes(k, opts) {
      if (k.endsWith('.json')) return manifest;
      assert.equal(opts?.ifMatch, 'pin');
      return file.subarray(opts!.offset!, opts!.offset! + opts!.length!);
    },
  };
  const service = {
    async snapshot(id: string) {
      return snapshots[id];
    },
  };
  const params = new URLSearchParams({
    catalogId: 'spicygov',
    catalogSha256: digest,
    proceeding: '00-1',
    versionId: 'fcc-proceedings-v',
    representationId: 'fcc-proceedings-file',
  });
  const read = (etag = '"live"', status = 200) =>
    readFilings(service, store, params, signal, async (_, init) => {
      assert.equal(init?.method, 'HEAD');
      return new Response(null, { status, headers: { etag, 'content-length': '42' } });
    });
  return { read, params, store, file, manifest, snapshots };
}

test('FCC pages stop at the next proceeding and refuse stale, withheld and damaged inputs', async () => {
  const { read, params, store, file, manifest, snapshots } = fixture();
  assert.equal(await offersFilings(store, snapshots.spicygov, 'fcc-proceedings'), true);
  assert.equal(await offersFilings(store, snapshots.spicygov, 'fcc-filings'), false);
  const first = await read();
  assert.equal(first.total, 11);
  assert.equal(first.nextOffset, 10);
  params.set('offset', '10');
  await assert.rejects(read(), /index changed/i);
  params.set('version', first.version);
  params.set('catalogId', 'spicyregs');
  const last = await read();
  assert.deepEqual(
    last.rows.map((r) => r.id_submission),
    ['10'],
  );
  assert.equal(last.nextOffset, null);
  await assert.rejects(read('"replaced"'), /files changed/);
  await assert.rejects(read('"live"', 503), { code: 'index_unavailable', status: 503 });
  params.set('offset', '0');
  params.set('proceeding', 'absent');
  assert.equal((await read()).total, 0);
  params.set('proceeding', '00-1');
  file[8] ^= 1;
  await assert.rejects(read(), /could not be read|verified/);
  const assembly = snapshots.spicygov.catalog.extensions![ASSEMBLY] as any;
  assembly.disclosedDefinitionPaths['fcc-filings'].pop();
  await assert.rejects(read(), /withheld/);
  manifest[manifest.indexOf('00-1')] = 49;
  await assert.rejects(openIndex(store, 'fcc-filings', 'fcc-filings-v1', signal), /verified/);
});
