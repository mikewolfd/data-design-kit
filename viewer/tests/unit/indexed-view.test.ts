import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import type { CatalogSnapshot } from '../../src/domain/types';
import { readOffers } from '../../src/lib/offers';
import { offeredViews, readCombinedView } from '../../src/server/combined-view';
import { openIndex, type IndexedSource } from '../../src/server/indexed-view';
import type { ObjectByteStorePort } from '../../src/server/ports';
import { prepareRowAction, readRowAction } from '../../src/server/row-action-read';
import { RowActionOutcome } from '../../src/domain/row-actions';
import { ASSEMBLY, ViewerError } from '../../src/server/shared';
import { list, pin as publishedPin } from './published-list';

const digest = 'a'.repeat(64);
const signal = new AbortController().signal;

function rangeStore(data: string[]) {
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
  return { store, file, manifest };
}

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
      federation: { digest, list, pin: publishedPin(id), links: [] },
    } as unknown as CatalogSnapshot;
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
    index.update(view='fcc-filings',recipe='fcc-filings-v2',sources=sources,digests={k:'a'*64 for k in sources})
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
  const { store, file, manifest } = rangeStore(data);
  const service = {
    offers: () => readOffers(profile),
    async snapshot(id: string) {
      return snapshots[id];
    },
  };
  const params = new URLSearchParams({
    catalogId: 'spicygov',
    catalogSha256: digest,
    view: 'fcc-filings',
    key: '00-1',
    versionId: 'fcc-proceedings-v',
    representationId: 'fcc-proceedings-file',
  });
  const live =
    (etag = '"live"', status = 200): typeof fetch =>
    async (_, init) => {
      assert.equal(init?.method, 'HEAD');
      // Cloudflare throws on this value and Node doesn't, so the live site once hid every list.
      assert.notEqual(init?.redirect, 'error');
      if (status === 302) assert.equal(init?.redirect, 'manual');
      return new Response(null, { status, headers: { etag, 'content-length': '42' } });
    };
  const read = (etag?: string, status?: number) =>
    readCombinedView(service, store, params, signal, live(etag, status));
  return { live, read, params, service, store, file, manifest, snapshots };
}

test('pages of a combined view stop at the next group and refuse stale, withheld and damaged inputs', async () => {
  const { live, read, params, service, store, file, manifest, snapshots } = fixture();
  const offered = (id: string, from = service, etag?: string) =>
    offeredViews(from, store, snapshots.spicygov, id, signal, live(etag));
  const [view] = await offered('fcc-proceedings');
  assert.deepEqual([view.id, view.from, view.words.records], ['fcc-filings', 'name', 'filings']);
  assert.deepEqual(await offered('fcc-filings'), []);
  assert.deepEqual(await offered('fcc-proceedings', service, '"replaced"'), []);
  assert.deepEqual(
    await offered('fcc-proceedings', { ...service, offers: () => readOffers({}) }),
    [],
  );
  params.set('view', 'other');
  await assert.rejects(read(), { code: 'invalid_request' });
  params.set('view', 'fcc-filings');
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
  await assert.rejects(read('"live"', 302), { code: 'index_unavailable', status: 503 });
  params.set('offset', '0');
  params.set('key', 'absent');
  assert.equal((await read()).total, 0);
  params.set('key', '00-1');
  file[8] ^= 1;
  await assert.rejects(read(), /could not be read|verified/);
  const assembly = snapshots.spicygov.catalog.extensions![ASSEMBLY] as any;
  assembly.disclosedDefinitionPaths['fcc-filings'].pop();
  await assert.rejects(read(), /withheld/);
  manifest[manifest.indexOf('00-1')] = 49;
  await assert.rejects(openIndex(store, 'fcc-filings', 'fcc-filings-v2', signal), /verified/);
});

test('a catalog relationship works in either direction across files and pages', async () => {
  const id = 'urn:test:station-observations';
  const fields = ['code', 'observed_at'];
  const paths = fields.map((field) => [{ field }]);
  const columns = { code: 'integer', observed_at: 'timestamp', label: 'string' };
  const sources: Record<string, IndexedSource> = {};
  const catalog: any = {
    id: 'urn:test:weather',
    audience: 'public',
    datasets: [],
    versions: [],
    representations: [],
    relationships: [
      {
        id,
        source: { dataset: 'stations', paths },
        target: { dataset: 'observations', paths },
        match: 'equal',
        nulls: 'skip',
        scope: 'same_release',
      },
    ],
    releases: [{ id: 'release', membership: 'complete', members: [] }],
    extensions: { [ASSEMBLY]: { disclosedDefinitionPaths: {} } },
  };
  for (const [side, alias] of Object.entries({ source: 'stations', target: 'observations' })) {
    const binding = {
      datasetId: alias,
      versionId: alias + '-v',
      representationId: alias + '-files',
      releaseId: 'release',
    };
    const location = 'https://example.org/' + alias + '/';
    const members = [0, 1].map((i) => ({ path: location + i + '.parquet', sha256: digest }));
    sources[side] = {
      binding,
      catalogSha256: digest,
      members: members.map(({ path, sha256 }) => ({ location: path, sha256 })),
    };
    catalog.extensions[ASSEMBLY].disclosedDefinitionPaths[alias] = [...paths, [{ field: 'label' }]];
    catalog.datasets.push({ id: alias, alias });
    catalog.versions.push({
      id: binding.versionId,
      dataset: alias,
      retention: 'present',
      reference: { value: { location } },
    });
    catalog.releases[0].members.push(binding.versionId);
    catalog.representations.push({
      id: binding.representationId,
      version: binding.versionId,
      mediaType: 'application/vnd.apache.parquet',
      availability: 'available',
      location,
      members,
    });
  }
  const snapshot = {
    id: 'weather',
    mode: 'application',
    audience: 'public',
    identity: { catalogSha256: digest },
    capabilities: { read: true },
    catalog,
  } as CatalogSnapshot;
  const service = {
    async snapshot() {
      return snapshot;
    },
    async list() {
      return { catalogs: [snapshot], unavailable: [] };
    },
  };
  const data = execFileSync(
    process.env.DDK_TEST_PYTHON || '../.venv/bin/python',
    [
      '-c',
      `
import json,sys,tempfile,base64
from pathlib import Path
import pyarrow as pa, pyarrow.parquet as pq
from ddk.indexed_view import _bytes,_sha,_write
from ddk.indexed_join import EqualityJoin
rel,fields,columns,sources = json.load(sys.stdin)
view=object.__new__(EqualityJoin)
view.join=dict(id=rel, nulls="skip")
files={}
with tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp)
    for side, sizes in [('source',[1,1]),('target',[6,5])]:
        view.join[side]=dict(catalog='weather',dataset=sources[side]['binding']['datasetId'],
                             fields=fields,columns=columns,select=None,when=[])
        files[side]=[]
        for m,n in enumerate(sizes):
            path=root/(side+str(m)+'.parquet')
            pq.write_table(pa.table(dict(code=[9007199254740993]*n,
                  observed_at=pa.array([-999]*n,type=pa.timestamp('ns',tz='UTC')),
                  label=[str(m)+'-'+str(i) for i in range(n)])),path)
            files[side].append((m,path,{}))
    path=root/'result.parquet'
    index=_write(path,view,files,root)
    index.update(view='join-'+_sha(rel.encode()),recipe=view.recipe,sources=sources,join=view.join,
                 digests={s:['a'*64]*2 for s in sources})
    print(json.dumps(dict(schema_version='ddk-range-index-v1',index=index,version=_sha(_bytes(index)))))
    print(base64.b64encode(path.read_bytes()).decode())
`,
    ],
    {
      input: JSON.stringify([id, fields, columns, sources]),
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: '../src' },
    },
  ).split('\n');
  const { store } = rangeStore(data);
  const key = {
    code: { $number: '9007199254740993' },
    observed_at: { type: 'timestamp', unit: 'ns', value: { $number: '-999' } },
  };
  const run = async (direction: string, row: any = key, indexPage?: unknown) => {
    const context = sources[direction === 'forward' ? 'source' : 'target'].binding;
    const action = prepareRowAction({
      row,
      action: {
        id: 'record-link',
        kind: 'follow_relationship',
        label: 'Related',
        context,
        relationshipId: id,
      },
    });
    if (action instanceof RowActionOutcome) throw Error(action.refusalReason);
    return readRowAction(
      snapshot,
      action,
      row,
      async () => {
        throw Error('unexpected scan');
      },
      service,
      { direction, targetCatalogId: snapshot.id, targetCatalogSha256: digest, indexPage },
      { store },
    );
  };
  const first = await run('forward');
  assert.equal(first?.indexPage?.total, 11);
  assert.deepEqual(first.indexPage.positions[6], { member: 1, row: 0 });
  const last = await run('forward', key, { token: first.indexPage.token, offset: 10 });
  assert.equal(last?.status, 'multiple');
  assert.equal(last.records[0].label, '1-4');
  assert.deepEqual((await run('reverse', last.records[0]))?.indexPage?.positions, [
    { member: 0, row: 0 },
    { member: 1, row: 0 },
  ]);
  assert.equal(
    (await run('forward', { ...key, code: { $number: '9007199254740992' } }))?.status,
    'missing',
  );
  await assert.rejects(run('reverse', key, { token: first.indexPage.token, offset: 10 }), {
    code: 'cursor_mismatch',
  });
  const get = store.getBytes;
  store.getBytes = async () => {
    throw new ViewerError('object_missing', 'No published index', 404);
  };
  // The ordinary reader is available only on a first request.
  await assert.rejects(run('forward'), /unexpected scan/);
  await assert.rejects(run('forward', key, { token: first.indexPage.token, offset: 10 }), {
    code: 'index_stale',
  });
  store.getBytes = get;
  catalog.representations[1].members[1].sha256 = 'b'.repeat(64);
  await assert.rejects(run('forward'), { code: 'index_stale' });
});
