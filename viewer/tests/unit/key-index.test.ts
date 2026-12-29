import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { parquetMetadata } from 'hyparquet';
import { readOffsetIndex } from 'hyparquet/src/indexes.js';
import { POST } from '../../src/pages/api/read';
import { setTestPlatformContainer } from '../../src/server/container';
import { ReadTrace } from '../../src/server/read-trace';
import {
  CloudflareEdgeCatalogService,
  CloudflareR2ObjectStore,
} from '../../src/server/cloudflare-platform';
import {
  clearParquetFooterCache,
  getCachedParquetFooter,
  newReadTelemetry,
  openShard,
  queryRemoteParquetShards,
  rowGroupPurelyMatchesEq,
  setCachedParquetFooter,
  shardSession,
  type CachedParquetFooter,
} from '../../src/server/hyparquet-shards';
import {
  KEY_INDEX_EXT,
  datasetKeyIndexes,
  queryRemoteRows,
  type KeyIndex,
} from '../../src/server/key-index';
import { linkRule } from '../../src/domain/link-rules';
import { NodeLocalCatalogService } from '../../src/server/node-platform';
import { resolveVersionInputCached } from '../../src/server/local-shard-pinning';
import { reader, walkPages } from '../../src/server/parquet-window';
import { access } from '../../src/server/registry';
import { ViewerError } from '../../src/server/shared';

// The generator writes the source rows as JSON as well as Parquet. Expected results come from
// filtering that JSON, never from the reader. Files: 700 rows, none, 500, 800 (no page index).
const GENERATOR = String.raw`
import hashlib, json, os, random, sys
import pyarrow as pa, pyarrow.parquet as pq
out, rng = sys.argv[1], random.Random(7)
COUNTS = [700, 0, 500, 800]
TOTAL = sum(COUNTS)
OWNERS = {699: 'two', 700: 'two'}
OWNERS.update({i: 'ten' for i in [0, 1, 199, 200, 650, 1199, 1200, 1500, 1501, 1999]})
OWNERS.update({i: 'heavy' for i in range(25, TOTAL, 170)})
OWNERS.update({300: 'huge', 900: 'huge'})
BODY = {'heavy': 50_000, 'huge': 117_500}
rows = []
for i in range(TOTAL):
    owner = OWNERS.get(i) or ('many' if i % 15 == 4 else None if i % 50 == 7 else 'o%d' % i)
    rows.append({
        'id': str(99500 + i * 700), 'owner': owner,
        # part_b runs backwards, so index order within one part_a is the reverse of file order.
        'part_a': 'p%d' % (i % 9), 'part_b': '%05d' % (TOTAL - i),
        'kind': 'x' if i % 3 else 'y', 'n': i, 'tag': 'only' if i == 4 else ('a%d' if i % 2 else 'z%d') % i,
        'body': rng.randbytes(BODY[owner]).hex() if owner in BODY else 'row %d' % i,
    })
schema = pa.schema([(c, pa.int64() if c == 'n' else pa.string()) for c in rows[0]])
members, at = [], 0
for f, count in enumerate(COUNTS):
    path = os.path.join(out, 'part%d.parquet' % f)
    pq.write_table(pa.Table.from_pylist(rows[at:at + count], schema), path, row_group_size=200,
                   write_page_index=f < 3, max_rows_per_page=40)
    data = open(path, 'rb').read()
    members.append({'sha256': hashlib.sha256(data).hexdigest(), 'rows': count, 'byteSize': len(data)})
    at += count

def write_index(name, columns, entries, total, members, types=None, group=400, page=64, legacy=False):
    """entries: (key values, position) in index order."""
    table = pa.table({**{c: pa.array([key[j] for key, _ in entries], (types or {}).get(c, pa.string())) for j, c in enumerate(columns)},
                      '__row_pos': pa.array([at for _, at in entries], pa.int64())})
    if legacy:
        legacy_members = [{'sha256': 'sha256:' + m['sha256'], 'rows': m['rows'], 'byteSize': m['byteSize']} for m in members]
        facts = {'version': 1, 'table': 'observations', 'identity': columns, 'rows': total,
                 'null_keys': 0, 'duplicate_keys': 0, 'members': legacy_members}
        meta_key = 'spicy_regs.key_index.v1'
    else:
        facts = {'version': 1, 'columns': columns, 'rows': total, 'members': members}
        meta_key = 'ddk.key_index.v1'
    pq.write_table(table.replace_schema_metadata({meta_key: json.dumps(facts)}),
                   os.path.join(out, name + '.parquet'), compression='zstd', row_group_size=group,
                   write_page_index=True, max_rows_per_page=page, use_dictionary=columns[:-1])

def index(name, columns, members=members, shift=0, ties=1, **kwargs):
    order = sorted(range(TOTAL), key=lambda i: [(rows[i][c] is None, (rows[i][c] or '').encode()) for c in columns] + [i * ties])
    write_index(name, columns, [([rows[i][c] for c in columns], (i + shift) % TOTAL) for i in order], TOTAL, members, **kwargs)

first, *others = members
index('by-id', ['id'])
index('by-owner', ['owner'])
index('legacy-by-owner', ['owner'], legacy=True)
index('large-by-owner', ['owner'], group=2, page=2)
index('by-parts', ['part_a', 'part_b'])
index('other-files', ['owner'], members=[{**first, 'sha256': '0' * 64}, *others])
index('other-sizes', ['owner'], members=[{**first, 'byteSize': first['byteSize'] + 1}, *others])
index('other-rows', ['owner'], members=[{**first, 'rows': 699}, {**others[0], 'rows': 1}, *others[1:]])
index('short-counts', ['owner'], members=[{**first, 'rows': 690}, others[0], {**others[1], 'rows': 510}, others[2]])
index('wrong-rows', ['owner'], shift=1)
index('wrong-ids', ['id'], shift=200)
index('ties-reversed', ['owner'], ties=-1)

def dataset(name, columns, key, types=None, index_types=None, swap=None, **layout):
    """More files with an index on one column. swap exchanges two positions in the index."""
    paths, found = [], []
    for part, table in enumerate(columns):
        path = os.path.join(out, name + str(part) + '.parquet')
        pq.write_table(pa.table(table, schema=types), path, **layout)
        data = open(path, 'rb').read()
        found.append({'sha256': hashlib.sha256(data).hexdigest(), 'rows': len(table['n']), 'byteSize': len(data)})
    keys = [k for table in columns for k in table[key]]
    entries = sorted((([k], i) for i, k in enumerate(keys)), key=lambda e: (e[0], e[1]))
    if swap: entries = [(k, {swap[0]: swap[1], swap[1]: swap[0]}.get(at, at)) for k, at in entries]
    if index_types: entries = [([k[0] * 1000], at) for k, at in entries]
    write_index(name + '-index', [key], entries, len(keys), found, index_types, 16_384, 1_024)

# Small dictionary-encoded chunks, one page per group, and a key index larger than the tail read.
dataset('compact', [{'key': ['k%05d' % i for i in range(48_000)], 'n': list(range(48_000))}], 'key',
        row_group_size=8_000, write_page_index=True)
# One key on more rows than are held as candidates.
dataset('crowd', [{'all': ['k'] * 10_500, 'n': list(range(10_500))}], 'all')
# ZIP Codes of five and nine digits, and codes near them that are something else. In files, the order is not the key's.
zips = ['20001', '200011234', '20001-5678', '200019', '20002', '20000', '2000', 'M5V 2T6']
dataset('zips', [{'zip': [zips[(i * 5 + f) % 8] for i in range(6_000)], 'n': list(range(f * 6_000, (f + 1) * 6_000))} for f in range(2)] +
        [{'zip': ['20001'] * 9_000, 'n': list(range(12_000, 21_000))}], 'zip', row_group_size=1_000, write_page_index=True)
# The same instants in different units: equal numbers mean different times.
at = [1_700_000_000_000 + i * 1000 for i in range(50)]
dataset('clock', [{'at': at, 'n': list(range(50))}], 'at', pa.schema([('at', pa.timestamp('ms')), ('n', pa.int64())]), {'at': pa.timestamp('us')})
# Two files whose footers are over 512 KB each.
dataset('wide', [{'key': ['k'] * 300, 'n': list(range(300)), **{'c%d' % c: ['%d-%0200d' % (f, r) for r in range(300)] for c in range(5)}} for f in range(2)], 'key', row_group_size=1)
# Ten rows per key in row groups of twenty, with one position of k03 and one of k27 exchanged.
dataset('lanes', [{'key': ['k%02d' % (i // 10) for i in range(400)], 'n': list(range(400))}], 'key', swap=(39, 279), row_group_size=20)
# A chunk over 1 MiB without an offset index, whose page headers are walked, and its twin with one.
text = [rng.randbytes(1_000).hex() for _ in range(1_500)]
for name, paged in (('tall', False), ('twin', True)):
    dataset(name, [{'key': ['k'] * 1_500, 'n': list(range(1_500)), 'text': text}], 'key',
            use_dictionary=False, data_page_size=200_000, write_batch_size=10, max_rows_per_page=1_500, write_page_index=paged)
json.dump(text, open(os.path.join(out, 'text.json'), 'w'))

# Pure-match O(1) skipping fixtures (DDK-225):
# 1) 12 row groups of 1,000 rows: RG 0 = 'aaa', RG 1..10 = 'hot', RG 11 = 'zzz', split across 2 base shards.
# Use uncompressed index so its file exceeds the 72 KiB initial tail probe and skipped RGs stay unfetched over HTTP.
def write_custom_index(name, keys, members, group=1_000, page=200, use_dict=False, compression='zstd'):
    entries = sorted((([k], i) for i, k in enumerate(keys)), key=lambda e: ((e[0][0] is None, e[0][0] or ''), e[1]))
    table = pa.table({'key': pa.array([k[0] for k, _ in entries], pa.string()),
                      '__row_pos': pa.array([at for _, at in entries], pa.int64())})
    facts = {'version': 1, 'columns': ['key'], 'rows': len(keys), 'members': members}
    pq.write_table(table.replace_schema_metadata({'ddk.key_index.v1': json.dumps(facts)}),
                   os.path.join(out, name + '.parquet'), compression=compression, row_group_size=group,
                   write_page_index=True, max_rows_per_page=page, use_dictionary=use_dict)

def write_shards(prefix, parts, row_group_size=1_000, max_rows_per_page=200, write_page_index=True, compression='zstd'):
    members = []
    for idx, part in enumerate(parts):
        path = os.path.join(out, f'{prefix}{idx}.parquet')
        pq.write_table(pa.table(part), path, row_group_size=row_group_size,
                       max_rows_per_page=max_rows_per_page, write_page_index=write_page_index, compression=compression)
        raw = open(path, 'rb').read()
        members.append({'sha256': hashlib.sha256(raw).hexdigest(), 'rows': len(part['n']), 'byteSize': len(raw)})
    return members

pure_keys = ['aaa'] * 1_000 + ['hot'] * 10_000 + ['zzz'] * 1_000
pure_members = write_shards('hot-pure', [
    {'key': pure_keys[:6_000], 'n': list(range(6_000))},
    {'key': pure_keys[6_000:], 'n': list(range(6_000, 12_000))},
])
write_custom_index('hot-pure-index', pure_keys, pure_members, group=1_000, page=200, compression='NONE')

# 2) Single row group with 15 pure-match pages ('hot'), 1 mixed page, and 4 non-matching pages ('zzz').
# Add a padding column so the file exceeds the 64 KiB initial tail probe and skipped page 0 stays unfetched over HTTP.
page_keys = ['hot'] * 3_000 + ['hot' if i % 2 == 0 else 'other' for i in range(200)] + ['zzz'] * 800
page_members = write_shards('hot-pages', [{
    'key': page_keys,
    'n': list(range(len(page_keys))),
    'pad': ['p%060d' % i for i in range(len(page_keys))],
}], row_group_size=4_000, max_rows_per_page=200, write_page_index=True, compression='NONE')
write_custom_index('hot-pages-index', page_keys, page_members, group=4_000, page=200)

# 3) Row groups where min === max === 'hot' BUT null_count > 0 (must never be treated as pure match!).
null_keys = [None if i % 5 == 0 else 'hot' for i in range(2_000)]
null_members = write_shards('hot-nulls', [{'key': null_keys, 'n': list(range(len(null_keys)))}],
                            row_group_size=500, max_rows_per_page=100, write_page_index=True)
write_custom_index('hot-nulls-index', null_keys, null_members, group=500, page=100)

# 4) Valid key index with 80 RGs and write_statistics=False (unskippable) so deep offset exhausts LOOKUP_BUDGET.maxRequests (64).
budget_keys = ['hot'] * 8_000
budget_members = write_shards('hot-budget', [
    {'key': budget_keys[:4_000], 'n': list(range(4_000))},
    {'key': budget_keys[4_000:], 'n': list(range(4_000, 8_000))},
], row_group_size=100, max_rows_per_page=50, write_page_index=True)
budget_table = pa.table({'key': pa.array(budget_keys, pa.string()),
                         '__row_pos': pa.array(list(range(8_000)), pa.int64())})
budget_facts = {'version': 1, 'columns': ['key'], 'rows': 8_000, 'members': budget_members}
pq.write_table(budget_table.replace_schema_metadata({'ddk.key_index.v1': json.dumps(budget_facts)}),
               os.path.join(out, 'hot-budget-index.parquet'), compression='NONE', row_group_size=100,
               write_page_index=False, write_statistics=False, use_dictionary=False)

# 5) Single-RG shard with misaligned page boundaries across two filter columns ('a' and 'b').
# 'a' is pure 'x' for [0, 2500), mixed in [2500, 3000), 'z' in [3000, 4000).
# 'b' is pure 'y' + padding for [0, 2200), mixed in [2200, 2400), 'w' in [2400, 4000).
# Because 'b' has much larger values, data_page_size flushes 'b' far more often than 'a'.
b_pure = 'y' + ('b' * 120)
a_col = ['x'] * 2_500 + ['x' if i % 2 == 0 else 'z' for i in range(500)] + ['z'] * 1_000
b_col = [b_pure] * 2_200 + [b_pure if i % 2 == 0 else 'w' for i in range(200)] + ['w'] * 1_600
pq.write_table(
    pa.table({'a': a_col, 'b': b_col, 'n': list(range(4_000))}),
    os.path.join(out, 'hot-misaligned0.parquet'),
    row_group_size=4_000,
    write_batch_size=100,
    data_page_size=20_000,
    max_rows_per_page=1_000,
    write_page_index=True,
    use_dictionary=False,
    compression='NONE',
)

bad = bytearray(open(os.path.join(out, 'by-owner.parquet'), 'rb').read())
footer = len(bad) - 8 - int.from_bytes(bad[-8:-4], 'little')
bad[footer:footer + 40] = bytes([255]) * 40
open(os.path.join(out, 'bad-footer.parquet'), 'wb').write(bad)
# Index whose footer alone exceeds the 72 KiB initial index tail probe while its prefix stays <= 64 KiB.
big_meta = {**dict(pq.read_table(os.path.join(out, 'by-owner.parquet')).schema.metadata), b'pad': b'p' * 34_000}
pq.write_table(pq.read_table(os.path.join(out, 'by-owner.parquet')).replace_schema_metadata(big_meta),
               os.path.join(out, 'huge-footer.parquet'))
pq.write_table(pq.read_table(os.path.join(out, 'by-owner.parquet')).replace_schema_metadata({}),
               os.path.join(out, 'no-facts.parquet'))
pq.write_table(pa.Table.from_pylist(rows, schema), os.path.join(out, 'single.parquet'), row_group_size=250)
data = open(os.path.join(out, 'single.parquet'), 'rb').read()
single = [{'sha256': hashlib.sha256(data).hexdigest(), 'rows': TOTAL, 'byteSize': len(data)}]
index('single-by-owner', ['owner'], members=single)
json.dump(rows, open(os.path.join(out, 'rows.json'), 'w'))
`;

type Row = {
  id: string;
  owner: string | null;
  part_a: string;
  part_b: string;
  kind: string;
  n: number;
  tag: string;
  body: string;
};
const COLUMNS = ['id', 'owner', 'part_a', 'part_b', 'kind', 'n', 'tag', 'body'];
const BASE = 'https://keys.example.org';
const PARTS = ['part0', 'part1', 'part2', 'part3'];
const COUNTS = [700, 0, 500, 800];
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const files = new Map<string, Buffer>();
let rows: Row[];

before(() => {
  const out = mkdtempSync(join(tmpdir(), 'ddk-key-index-'));
  try {
    execFileSync(process.env.DDK_TEST_PYTHON ?? resolve('../.venv/bin/python'), [
      '-c',
      GENERATOR,
      out,
    ]);
    rows = JSON.parse(readFileSync(join(out, 'rows.json'), 'utf8'));
    for (const name of readdirSync(out))
      files.set(name.replace('.parquet', ''), readFileSync(join(out, name)));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
after(() => clearParquetFooterCache());

const keyIndex = (name: string, columns: string[]): KeyIndex => ({
  dataset: 'observations',
  columns,
  url: `${BASE}/${name}`,
  sha256: files.get(name) ? sha256(files.get(name)!) : '0'.repeat(64),
  byteSize: files.get(name)?.length ?? 1,
  rows: rows.length,
});
const INDEXES = () => [
  keyIndex('by-id', ['id']),
  keyIndex('by-owner', ['owner']),
  keyIndex('by-parts', ['part_a', 'part_b']),
];

/** Serve the fixtures over ranged GET and record which files each read opens. */
function serve(
  t: TestContext,
  onRequest?: (name: string, start: number) => Response | void,
  etag = '"v1"',
) {
  clearParquetFooterCache();
  const opened: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const name = new URL(String(input)).pathname.slice(1);
    opened.push(name);
    if (init.method === 'HEAD')
      return new Response(null, {
        headers: { etag, 'content-length': String(files.get(name)!.length) },
      });
    const [, start, end] = /^bytes=(\d+)-(\d+)$/
      .exec(new Headers(init.headers).get('range')!)!
      .map(Number);
    const custom = onRequest?.(name, start!);
    if (custom) return custom;
    init.signal?.throwIfAborted();
    const bytes = files.get(name);
    if (!bytes) return new Response(null, { status: 404 });
    return new Response(bytes.subarray(start, end! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag, 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  });
  return opened;
}

/** Mount a catalog release that pins the fixture files and names `indexes`. */
async function mount(
  indexes: KeyIndex[],
  {
    names = PARTS,
    counts = COUNTS,
    disclosed = COLUMNS,
    cols = COLUMNS,
    sourceMode = 'pinned',
  } = {},
) {
  const fixture = (name: string) => JSON.parse(readFileSync(`fixtures/watershed/${name}`, 'utf8'));
  const [catalog, lock] = [fixture('catalog.ddk.json'), fixture('catalog.lock.json')];
  const members = names.map((name, i) => ({
    path: `${BASE}/${name}`,
    sha256: sha256(files.get(name)!),
    byteSize: files.get(name)!.length,
    rowCount: name === 'single' ? rows.length : (counts[PARTS.indexOf(name)] ?? counts[i]),
  }));
  const [rep, version] = [catalog.representations[0], catalog.versions[0]];
  delete rep.location;
  rep.sourceMode = sourceMode;
  // Make stations' reverse link reach observations by owner.
  catalog.selections[0].release = catalog.releases[0].id;
  catalog.relationships[0].source.paths = [[{ field: 'owner' }]];
  rep.mediaType = 'application/vnd.apache.parquet';
  if (members.length > 1) rep.members = members;
  else {
    const [{ path: location, sha256: digest, ...size }] = members as [(typeof members)[0]];
    Object.assign(rep, { location, ...size });
    version.reference.value = { location, sha256: digest };
  }
  catalog.extensions[KEY_INDEX_EXT] = { schemaVersion: 1, indexes };
  const assembly = catalog.extensions['urn:ddk:catalog:assembly'];
  assembly.datasetDefinitions.observations.properties = cols.map((name) => ({
    name,
    logicalType: name === 'n' ? 'integer' : 'string',
    physicalType: name === 'n' ? 'int64' : 'string',
  }));
  assembly.disclosedDefinitionPaths.observations = disclosed.map((field) => [{ field }]);
  const stored: Record<string, Uint8Array> = {
    'catalog.ddk.json': Buffer.from(JSON.stringify(catalog)),
    'catalog.report.json': readFileSync('fixtures/watershed/catalog.report.json'),
  };
  for (const output of lock.extensions['urn:ddk:catalog:output-set'])
    if (stored[output.path]) output.sha256 = sha256(stored[output.path]!);
  stored['catalog.lock.json'] = Buffer.from(JSON.stringify(lock));
  const service = new CloudflareEdgeCatalogService(
    { head: async () => ({}), getBytes: async (key) => stored[key]! },
    [{ id: 'keys', prefix: '', lockSha256: sha256(stored['catalog.lock.json']!) }],
  );
  const scope = {
    catalogId: 'keys',
    datasetId: catalog.datasets[0].id,
    versionId: version.id,
    representationId: rep.id,
  };
  const read = (request: object, signal?: AbortSignal): Promise<any> =>
    service.read({ ...scope, ...request }, { signal });
  const catalogSha256 = sha256(stored['catalog.ddk.json']!);
  const [datasetId, versionId, representationId] = [
    'dataset:stations',
    'stations:v1',
    'stations:v1:json',
  ].map((id) => `urn:ddk-viewer:fixture:watershed:${id}`);
  return {
    read,
    service,
    scope,
    /** Follow the link from a station to the observations with this owner. */
    follow: (owner: string, cursor?: string): Promise<any> =>
      service.rowAction({
        catalogId: 'keys',
        catalogSha256,
        direction: 'reverse',
        targetCatalogId: 'keys',
        targetCatalogSha256: catalogSha256,
        action: {
          id: 'follow',
          label: 'Follow',
          kind: 'follow_relationship',
          relationshipId: catalog.relationships[0].id,
          context: { datasetId, versionId, representationId },
        },
        row: { code: owner },
        cursor,
      }),
    async pages(request: object) {
      const pages = [await read(request)];
      while (pages.at(-1).nextCursor)
        pages.push(await read({ ...request, cursor: pages.at(-1).nextCursor }));
      return pages;
    },
  };
}

const eq = (column: string, value: unknown) => ({ column, op: 'eq', value });
const exact = (found: Row[]) => found.map((row) => ({ ...row, n: { $number: String(row.n) } }));
const telemetry = (page: any) => page.readEvidence.details;

/** Warnings logged by the reader, each as its details. */
function warnings(t: TestContext) {
  const calls: any[] = [];
  t.mock.method(console, 'warn', (_message: string, details: unknown) => calls.push(details));
  return calls;
}

/** Read a standalone fixture through its own index. */
const shardOf = (name: string, rowCount: number) => ({
  url: `${BASE}/${name}`,
  sha256: sha256(files.get(name)!),
  byteSize: files.get(name)!.length,
  rowCount,
});
const query = (
  name: string,
  counts: number[],
  column: string,
  value: unknown,
  options: object = {},
) =>
  queryRemoteRows({
    shards: counts.map((count, i) => shardOf(name + i, count)),
    limit: 100,
    timeoutMs: 10_000,
    keyIndexes: [{ ...keyIndex(`${name}-index`, [column]), rows: counts.reduce((a, b) => a + b) }],
    filters: [{ column, op: 'eq', value }],
    ...options,
  });

/** Every page together must equal the source rows that pass `keep`, in file order, with no gap or repeat. */
function assertAllRows(pages: any[], keep: (row: Row) => boolean, path = 'key-index') {
  const expected = rows.filter(keep);
  assert.deepEqual(
    pages.flatMap((page) => page.rows),
    exact(expected),
  );
  assert.equal(pages.at(-1).hasMore, false);
  assert.equal(pages.at(-1).total, expected.length);
  for (const page of pages)
    assert.equal(telemetry(page).accessPath, path, telemetry(page).keyIndex?.notUsed);
}

test('range timing is opt-in, per request and records only offsets and durations', async (t) => {
  serve(t);
  const { service, scope } = await mount(INDEXES());
  setTestPlatformContainer({ catalogService: service } as any);
  t.after(() => setTestPlatformContainer(undefined));
  function post(traced: boolean, valid = true) {
    const request = new Request('https://viewer.example/api/read', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(traced ? { 'X-DDK-Trace': 'ranges' } : {}),
      },
      body: valid ? JSON.stringify({ ...scope, filters: [eq('id', rows[0]!.id)] }) : '{',
    });
    return POST({ request } as any) as Promise<Response>;
  }
  const [traced, plain] = await Promise.all([post(true), post(false)]);
  const header = 'X-DDK-Range-Timing';
  assert.equal(plain.headers.has(header), false);
  assert.equal(plain.status, 200);
  assert.deepEqual((await traced.json()).rows, (await plain.json()).rows);
  const timing = JSON.parse(traced.headers.get(header)!);
  assert.equal(timing.truncated, 0);
  assert.deepEqual([...new Set(timing.ranges.map((r: any) => r.role))], ['index', 'source']);
  for (const range of timing.ranges) {
    assert.deepEqual(Object.keys(range).sort(), [
      'atMs',
      'length',
      'ms',
      'ok',
      'role',
      'start',
      'via',
    ]);
    assert.ok(range.ok && range.ms >= 0 && range.atMs + range.ms <= timing.totalMs);
    assert.equal(range.via, 'http');
  }
  const invalid = await post(true, false);
  assert.equal(invalid.status, 400);
  assert.deepEqual(JSON.parse(invalid.headers.get(header)!).ranges, []);
});

test('range timing caps long scans and marks failed requests', () => {
  const trace = new ReadTrace();
  for (let i = 0; i < 44; i++) trace.range('source', 'object', 0, 1)?.(false);
  const headers = new Headers();
  trace.write(headers);
  const timing = JSON.parse(headers.get('X-DDK-Range-Timing')!);
  assert.equal(timing.truncated, 12);
  assert.equal(timing.ranges.length, 32);
  assert.equal(timing.ranges[0].ok, false);
});

test('a reused index span serves its subranges only after verification, respects cache=false, and refreshes LRU', async (t) => {
  const opened = serve(t);
  const footerBytes = files.get('compact-index')!;
  const flen = footerBytes.readUInt32LE(footerBytes.length - 8);
  const footerSha256 = sha256(
    footerBytes.subarray(footerBytes.length - 8 - flen, footerBytes.length - 8),
  );
  const index = { ...keyIndex('compact-index', ['key']), footerSha256, strongEtag: true };
  const open = (override: Partial<typeof index> = {}) => {
    const shard = { ...index, ...override };
    const session = shardSession(shard, { deadline: Date.now() + 5_000 }, 100, 100_000, 'index');
    session.fileSize = shard.byteSize;
    return session;
  };
  const first = open();
  const bytes = await first.readRange(20, 200);
  const expected = bytes.slice(5, 10);
  bytes.fill(0);

  // Unpromoted ranges must NOT be visible in isolate-global indexRanges.
  const beforePromote = open();
  await beforePromote.readRange(0, 4, false);
  assert.equal(opened.length, 2);
  await beforePromote.readRange(20, 200, false);
  assert.equal(opened.length, 3);

  // After verification promotes ranges, cache=false reads still must not enter indexRanges.
  first.promoteIndexRanges!();
  await first.readRange(250, 200, false);
  const afterPromote = open();
  await afterPromote.readRange(0, 4, false); // Verify this response's strong ETag without caching.
  await afterPromote.readRange(20, 200);
  assert.deepEqual(await afterPromote.readRange(25, 5), expected);
  assert.equal(opened.length, 5); // 3 earlier + 0..4 on afterPromote; 20..200 and 25..5 hit cache.
  await afterPromote.readRange(250, 200, false);
  assert.equal(opened.length, 6); // 250..200 was fetched with cache=false so it must miss.

  // footerSha256 is part of the indexRanges cache key.
  const otherPin = open({ footerSha256: 'f'.repeat(64) });
  await otherPin.readRange(0, 4, false);
  await otherPin.readRange(20, 200, false);
  assert.equal(opened.length, 8);

  // LRU refresh on overwrite keeps the refreshed entry alive past eviction of entry 1.
  clearParquetFooterCache();
  opened.length = 0;
  const writer = open();
  writer.promoteIndexRanges!();
  for (let i = 0; i < 32; i++) await writer.readRange(i * 10, 8);
  // A fresh session fetches 0..8 from origin before promoting, hitting storeIndexRange's overwrite path.
  const rewriter = open();
  await rewriter.readRange(0, 8);
  rewriter.promoteIndexRanges!();
  await rewriter.readRange(320, 8); // Insert 33rd entry; should evict offset 10, not offset 0.
  const readerSession = open();
  await readerSession.readRange(0, 4, false);
  const beforeCheck = opened.length;
  await readerSession.readRange(0, 8);
  assert.equal(
    opened.length,
    beforeCheck,
    'offset 0 must remain cached after LRU overwrite refresh',
  );
  await readerSession.readRange(10, 8);
  assert.equal(opened.length, beforeCheck + 1, 'offset 10 must be evicted as oldest');
});

test('corrupt > 72 KiB footer prefix is not retained in indexRanges', async (t) => {
  const real = files.get('huge-footer')!;
  const footerLen = real.readUInt32LE(real.length - 8);
  assert.ok(footerLen > 72 * 1024, `expected footer > 72 KiB, got ${footerLen}`);
  const footerStart = real.length - 8 - footerLen;
  const prefixLen = footerLen + 8 - 72 * 1024;
  assert.ok(prefixLen > 0 && prefixLen <= 64 * 1024, `unexpected prefixLen ${prefixLen}`);
  const footerSha256 = sha256(real.subarray(footerStart, real.length - 8));

  const corrupt = Buffer.from(real);
  corrupt[footerStart] ^= 0xff;
  let serveCorrupt = true;
  const opened: Array<{ name: string; start: number }> = [];
  clearParquetFooterCache();
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const name = new URL(String(input)).pathname.slice(1);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/
      .exec(new Headers(init.headers).get('range')!)!
      .map(Number);
    opened.push({ name, start: start! });
    const src = serveCorrupt ? corrupt : real;
    return new Response(src.subarray(start, end! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${start}-${end}/${src.length}` },
    });
  });

  const shard = {
    url: `${BASE}/huge-footer`,
    byteSize: real.length,
    sha256: sha256(real),
    footerSha256,
    strongEtag: true,
  };
  const badSession = shardSession(shard, { deadline: Date.now() + 5_000 }, 10, 512 * 1024, 'index');
  await assert.rejects(openShard(badSession, shard, newReadTelemetry()), {
    code: 'integrity_mismatch',
  });

  // Switch origin to valid bytes: a second session must NOT receive the corrupt footer prefix from indexRanges.
  serveCorrupt = false;
  opened.length = 0;
  const goodSession = shardSession(
    shard,
    { deadline: Date.now() + 5_000 },
    10,
    512 * 1024,
    'index',
  );
  const { footer } = await openShard(goodSession, shard, newReadTelemetry());
  assert.equal(footer.footerSha256, footerSha256);
  assert.ok(
    opened.some((req) => req.start === footerStart),
    'prefix must be refetched from origin, not served from indexRanges',
  );
});

test('unsealed > 64 KiB index skips eager source fetch and records a clean trace', async (t) => {
  const opened = serve(t);
  const large = files.get('large-by-owner')!;
  assert.ok(large.length > 65536);
  const single = files.get('single')!;
  const trace = new ReadTrace();
  const result = await queryRemoteRows({
    shards: [
      {
        url: `${BASE}/single`,
        sha256: sha256(single),
        byteSize: single.length,
        rowCount: rows.length,
      },
    ],
    keyIndexes: [keyIndex('large-by-owner', ['owner'])],
    filters: [{ column: 'owner', op: 'eq', value: 'ten' }],
    limit: 20,
    timeoutMs: 5_000,
    trace,
  });
  assert.equal(result.telemetry.accessPath, 'scan');
  assert.equal(result.telemetry.keyIndex?.rangeRequests, 0);
  assert.match(result.telemetry.keyIndex?.notUsed ?? '', /footerSha256/);
  assert.equal(opened.filter((name) => name === 'large-by-owner').length, 0);
  const headers = new Headers();
  trace.write(headers);
  const { ranges } = JSON.parse(headers.get('X-DDK-Range-Timing')!);
  assert.equal(ranges.filter((r: any) => r.role === 'index').length, 0);
  assert.equal(ranges.filter((r: any) => r.role === 'source' && r.ok === false).length, 0);
  assert.equal(
    ranges.filter((r: any) => r.role === 'source' && r.length === 64 * 1024).length,
    1,
    `expected exactly 1 source tail fetch, got ${JSON.stringify(ranges)}`,
  );
});

test('HEAD failures record ok: false in RangeTrace', async (t) => {
  for (const response of [
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 302, headers: { location: 'https://other.example/x' } }),
    () =>
      new Response(null, { status: 200, headers: { etag: 'W/"weak"', 'content-length': '128' } }),
    () => new Response(null, { status: 200, headers: { etag: '"v1"' } }),
  ]) {
    t.mock.method(globalThis, 'fetch', async () => response());
    const trace = new ReadTrace();
    const session = shardSession(
      { url: `${BASE}/unknown-size`, strongEtag: true },
      { deadline: Date.now() + 5_000, trace },
      4,
      1024,
      'source',
    );
    await assert.rejects(session.initTail());
    const headers = new Headers();
    trace.write(headers);
    const { ranges } = JSON.parse(headers.get('X-DDK-Range-Timing')!);
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].ok, false);
    t.mock.restoreAll();
  }
});

test('NodeLocalCatalogService.read forwards trace and options to access.read', async (t) => {
  const trace = new ReadTrace();
  let seenOptions: unknown;
  t.mock.method(access, 'read', async (_body: unknown, options?: unknown) => {
    seenOptions = options;
    return { ok: true };
  });
  const service = new NodeLocalCatalogService();
  await service.read({ catalogId: 'watershed' }, { trace });
  assert.equal((seenOptions as { trace?: ReadTrace } | undefined)?.trace, trace);
});

function compactIndex() {
  const bytes = files.get('compact-index')!;
  const footer = bytes.subarray(
    bytes.length - 8 - bytes.readUInt32LE(bytes.length - 8),
    bytes.length - 8,
  );
  return { ...keyIndex('compact-index', ['key']), rows: 48_000, footerSha256: sha256(footer) };
}

test('one source file opens alongside its index even for an absent key', async (t) => {
  const opened = serve(t);
  const fetchRange = globalThis.fetch;
  const first = new Set<string>();
  const ready = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const file = new URL(url).pathname.slice(1);
    first.add(file);
    if (first.size === 2) ready.resolve();
    await ready.promise;
    return fetchRange(url, init);
  });
  const index = compactIndex();
  const trace = new ReadTrace();
  const pending = query('compact', [index.rows], 'key', 'missing', {
    columns: ['key'],
    keyIndexes: [index],
    trace,
  });
  // Fail a serial opener without leaving the first fetch pending.
  await new Promise((resolve) => setImmediate(resolve));
  const parallel = first.size;
  ready.resolve();
  const result = await pending;
  assert.equal(parallel, 2);
  assert.equal(result.telemetry.accessPath, 'key-index');
  assert.deepEqual(result.rows, []);
  assert.equal(result.telemetry.rangeRequests, opened.length);
  const headers = new Headers();
  trace.write(headers);
  const { ranges } = JSON.parse(headers.get('X-DDK-Range-Timing')!);
  assert.equal(ranges.find((r: any) => r.role === 'source').length, 64 * 1024);
  assert.equal(ranges.find((r: any) => r.role === 'index').length, 72 * 1024);
});

test('repeated lookups revalidate the index and still read the one source page', async (t) => {
  let stale = false;
  const opened = serve(t, (name) => {
    if (stale && name === 'compact-index') return new Response(null, { status: 412 });
  });
  const index = compactIndex();
  const lookup = async (digest = index.sha256) => {
    opened.length = 0;
    const result = await query('compact', [index.rows], 'key', 'k00042', {
      columns: ['key'],
      keyIndexes: [{ ...index, sha256: digest }],
    });
    assert.deepEqual(result.rows, [{ key: 'k00042' }]);
    assert.equal(result.telemetry.rangeRequests, opened.length);
    return result.telemetry;
  };
  await lookup(); // Parse the footers.
  const repeat = await lookup();
  assert.equal(repeat.accessPath, 'key-index');
  assert.equal(opened.filter((file) => file === 'compact0').length, 1);
  assert.ok(repeat.keyIndex!.rangeRequests > 0);
  const other = await lookup('a'.repeat(64));
  assert.ok(other.keyIndex!.rangeRequests > repeat.keyIndex!.rangeRequests);
  stale = true;
  assert.equal((await lookup()).accessPath, 'scan');
});

test('a unique key opens only the file that holds it, whatever the length of the ID', async (t) => {
  const opened = serve(t);
  const { pages } = await mount(INDEXES());
  for (const row of [
    rows[0]!,
    rows[2]!,
    rows[699]!,
    rows[700]!,
    rows[1199]!,
    rows[1200]!,
    rows[1999]!,
  ]) {
    clearParquetFooterCache();
    opened.length = 0;
    assertAllRows(await pages({ filters: [eq('id', row.id)] }), ({ id }) => id === row.id);
    const part = row.n < 700 ? 'part0' : row.n < 1200 ? 'part2' : 'part3';
    assert.deepEqual([...new Set(opened)], ['by-id', part]);
  }
  assert.deepEqual([...new Set(rows.map(({ id }) => id.length))], [5, 6, 7]);
});

test('a missing key is an exact empty answer', async (t) => {
  serve(t);
  const { pages } = await mount(INDEXES());
  for (const id of ['99501', '0', '', '\u{10ffff}'])
    assertAllRows(await pages({ filters: [eq('id', id)] }), (row) => row.id === id);
});

test('repeated keys page in file order across file boundaries, exactly as a scan does', async (t) => {
  serve(t);
  const indexed = await mount(INDEXES());
  const scanned = await mount([]);
  for (const [owner, matches] of [
    ['two', 2],
    ['ten', 10],
    ['many', 132],
  ] as const) {
    assert.equal(rows.filter((row) => row.owner === owner).length, matches);
    for (const limit of [1, 7, 100]) {
      const request = { filters: [eq('owner', owner)], limit };
      const pages = await indexed.pages(request);
      assertAllRows(pages, (row) => row.owner === owner);
      assert.equal(pages.length, Math.ceil(matches / limit));
      const same = ({ rows, total, hasMore, outcome, columns, rowPositions }: any) => ({
        rows,
        total,
        hasMore,
        outcome,
        columns,
        rowPositions,
      });
      assert.deepEqual(pages.map(same), (await scanned.pages(request)).map(same));
    }
  }
  const past = { filters: [eq('owner', 'ten')], offset: 30 };
  const [a, b] = [await indexed.read(past), await scanned.read(past)];
  assert.deepEqual(
    [a.rows, a.total, a.hasMore, a.outcome],
    [b.rows, b.total, b.hasMore, b.outcome],
  );
});

test('the first column of a two-part key returns file order, not index order', async (t) => {
  serve(t);
  const { pages } = await mount(INDEXES());
  assertAllRows(
    await pages({ filters: [eq('part_a', 'p4')], limit: 50 }),
    (row) => row.part_a === 'p4',
  );
  const row = rows[1300]!;
  assertAllRows(
    await pages({ filters: [eq('part_b', row.part_b), eq('part_a', row.part_a)] }),
    ({ n }) => n === 1300,
  );
});

test('filters the index does not cover are applied to the rows it finds', async (t) => {
  serve(t);
  const { pages } = await mount(INDEXES());
  const many = eq('owner', 'many');
  assertAllRows(
    await pages({ filters: [eq('kind', 'y'), many], limit: 7 }),
    (r) => r.owner === 'many' && r.kind === 'y',
  );
  assertAllRows(
    await pages({ filters: [many, { column: 'n', op: 'gte', value: 1400 }], limit: 7 }),
    (r) => r.owner === 'many' && r.n >= 1400,
  );
  assertAllRows(await pages({ filters: [many, eq('kind', 'z')] }), () => false);
  assertAllRows(await pages({ filters: [many, eq('owner', 'ten')] }), () => false);
  // Two leading columns beat one, and the third filter is still applied.
  assertAllRows(
    await pages({
      filters: [eq('part_a', 'p4'), eq('part_b', rows[4]!.part_b), eq('owner', 'ten')],
    }),
    () => false,
  );
});

test('null keys, ranges and sorted reads scan as before', async (t) => {
  const opened = serve(t);
  const { pages } = await mount(INDEXES());
  assertAllRows(
    await pages({ filters: [eq('owner', null)], limit: 30 }),
    (row) => row.owner === null,
    'scan',
  );
  assertAllRows(
    await pages({ filters: [{ column: 'id', op: 'in', value: [rows[5]!.id] }] }),
    ({ n }) => n === 5,
    'scan',
  );
  assertAllRows(
    await pages({ filters: [eq('owner', 'ten')], sort: [{ column: 'n' }] }),
    (r) => r.owner === 'ten',
    'scan',
  );
  assert.ok(!opened.some((name) => name.startsWith('by-')));
});

test('a ZIP Code finds its nine-digit forms through the index, in file order, past the limit for rows still to filter', async (t) => {
  serve(t);
  const filters = linkRule({ id: 'urn:ddk:rule:zip-first-five', version: '1.0.0' })!
    .filters('200011234')!
    .map((filter) => ({ column: 'zip', ...filter }));
  const read = (offset: number, options: object = {}) =>
    query('zips', [6_000, 6_000, 9_000], 'zip', '', { filters, offset, ...options });
  const [first, late, scanned] = [
    await read(0),
    await read(13_450),
    await read(13_450, { keyIndexes: [] }),
  ];
  // Three of the eight codes, in 12,000 rows, are this ZIP Code. So are the 9,000 rows after them.
  assert.equal(first.total, 13_500);
  assert.equal(first.telemetry.accessPath, 'key-index', String(first.telemetry.keyIndex?.notUsed));
  assert.equal(late.telemetry.accessPath, 'key-index', String(late.telemetry.keyIndex?.notUsed));
  assert.equal(scanned.telemetry.accessPath, 'scan');
  assert.deepEqual([late.rows, late.total, late.hasMore], [scanned.rows, 13_500, false]);
  assert.ok(
    first.rows.every(({ zip }) => ['20001', '200011234', '20001-5678'].includes(String(zip))),
  );
  // A range with one end can reach most of a table, so it is scanned.
  const open = await read(0, { filters: [filters[0]] });
  assert.equal(open.telemetry.accessPath, 'scan');
});

test('a single-file dataset is matched by the digest on its version', async (t) => {
  serve(t);
  const { pages } = await mount([keyIndex('single-by-owner', ['owner'])], { names: ['single'] });
  assertAllRows(
    await pages({ filters: [eq('owner', 'many')], limit: 40 }),
    (row) => row.owner === 'many',
  );
  const stale = await mount([keyIndex('by-owner', ['owner'])], { names: ['single'] });
  assertAllRows(
    await stale.pages({ filters: [eq('owner', 'ten')] }),
    (row) => row.owner === 'ten',
    'scan',
  );
});

test('an index that is stale, damaged, missing or wrong is discarded for a scan', async (t) => {
  for (const [name, why] of [
    ['other-files', /other files/],
    ['other-sizes', /other files/],
    ['other-rows', /other files/],
    ['bad-footer', /./],
    ['no-facts', /other files/],
    ['absent', /remote_incomplete/],
    ['wrong-rows', /does not match the data/],
    ['ties-reversed', /invalid row positions/],
  ] as const) {
    await t.test(name, async (t) => {
      serve(t);
      const warned = warnings(t);
      const { pages } = await mount([keyIndex(name, ['owner'])]);
      const found = await pages({ filters: [eq('owner', 'ten')], limit: 4 });
      assertAllRows(found, (row) => row.owner === 'ten', 'scan');
      assert.match(telemetry(found[0]).keyIndex.notUsed, why);
      // One warning per reason, however many pages, says which index and why, never which key.
      assert.ok(found.length > 2);
      assert.deepEqual(
        warned.map(({ reason }) => reason),
        [...new Set(found.map((page) => telemetry(page).keyIndex.notUsed))],
      );
      assert.deepEqual([warned[0].dataset, warned[0].columns], ['observations', ['owner']]);
      assert.match(warned[0].reason, why);
      assert.ok(!JSON.stringify(warned).includes('ten'));
      if (name === 'ties-reversed') return; // Only a page read in index order depends on ties.
      // A wrong index can also hide behind filters it does not answer.
      assertAllRows(
        await pages({ filters: [eq('owner', 'ten'), eq('kind', 'x')] }),
        (row) => row.owner === 'ten' && row.kind === 'x',
        'scan',
      );
    });
  }
  await t.test('positions in row groups that cannot hold the key', async (t) => {
    serve(t);
    const { pages } = await mount([keyIndex('wrong-ids', ['id'])]);
    const { id, kind } = rows[10]!;
    assertAllRows(
      await pages({ filters: [eq('id', id), eq('kind', kind)] }),
      ({ n }) => n === 10,
      'scan',
    );
  });
  await t.test('one position in a row group that cannot hold the key', async (t) => {
    serve(t);
    for (const filters of [[], [{ column: 'n', op: 'gte', value: 0 }]]) {
      const found = await query('lanes', [400], 'key', 'k03', {
        filters: [{ column: 'key', op: 'eq', value: 'k03' }, ...filters],
      });
      assert.deepEqual(
        found.rows.map((row: any) => Number(row.n.$number)),
        [30, 31, 32, 33, 34, 35, 36, 37, 38, 39],
      );
      assert.match(found.telemetry.keyIndex!.notUsed!, /does not match the data/);
    }
  });
  await t.test('positions only in row groups another filter rules out', async (t) => {
    serve(t);
    const { pages } = await mount([keyIndex('wrong-rows', ['owner'])]);
    assertAllRows(
      await pages({ filters: [eq('owner', 'two'), eq('n', { $number: '699' })] }),
      ({ n }) => n === 699,
      'scan',
    );
  });
  await t.test('row counts the files themselves contradict', async (t) => {
    serve(t);
    const counts = [690, 0, 510, 800];
    for (const [name, why] of [
      ['by-owner', /other files/],
      ['short-counts', /does not match the data/],
    ] as const) {
      const { pages } = await mount([keyIndex(name, ['owner'])], { counts });
      const found = await pages({ filters: [eq('owner', 'ten')] });
      assertAllRows(found, (row) => row.owner === 'ten', 'scan');
      assert.match(telemetry(found[0]).keyIndex.notUsed, why);
    }
  });
  await t.test('key values in another unit', async (t) => {
    serve(t);
    const found = await query('clock', [50], 'at', { $number: '1700000003000' });
    assert.deepEqual(
      found.rows.map((row) => row.n),
      [{ $number: '3' }],
    );
    assert.equal(found.telemetry.accessPath, 'scan');
  });
  await t.test('more candidates than are held at once', async (t) => {
    serve(t);
    const warned = warnings(t);
    const found = await query('crowd', [10_500], 'all', 'k', {
      filters: [
        { column: 'all', op: 'eq', value: 'k' },
        { column: 'n', op: 'gte', value: 10_450 },
      ],
    });
    assert.equal(found.rows.length, 50);
    assert.match(found.telemetry.keyIndex!.notUsed!, /over 10000/);
    assert.deepEqual(warned, []);
  });
  await t.test('size differs from the catalog', async (t) => {
    serve(t);
    const { pages } = await mount([
      { ...keyIndex('by-owner', ['owner']), byteSize: files.get('by-owner')!.length - 1 },
    ]);
    assertAllRows(
      await pages({ filters: [eq('owner', 'ten')] }),
      (row) => row.owner === 'ten',
      'scan',
    );
  });
  await t.test('weak ETag', async (t) => {
    serve(t, undefined, 'W/"v1"');
    const { pages } = await mount(INDEXES());
    assertAllRows(
      await pages({ filters: [eq('owner', 'ten')] }),
      (row) => row.owner === 'ten',
      'scan',
    );
  });
  await t.test('ETag changes between ranges', async (t) => {
    let requests = 0;
    const large = files.get('large-by-owner')!;
    assert.ok(large.length > 65536);
    const footerLen = large.readUInt32LE(large.length - 8);
    const footerSha = sha256(large.subarray(large.length - 8 - footerLen, large.length - 8));
    serve(t, (name) => {
      if (name === 'large-by-owner' && ++requests > 1) return new Response(null, { status: 412 });
    });
    const { pages } = await mount([
      { ...keyIndex('large-by-owner', ['owner']), footerSha256: footerSha },
    ]);
    assertAllRows(
      await pages({ filters: [eq('owner', 'ten')] }),
      (row) => row.owner === 'ten',
      'scan',
    );
    assert.ok(requests > 1);
  });
  await t.test(
    'legacy spicy_regs.key_index.v1 is rejected and falls back cleanly to scan',
    async (t) => {
      serve(t);
      const { pages } = await mount([keyIndex('legacy-by-owner', ['owner'])]);
      const scanned = await pages({ filters: [eq('owner', 'ten')] });
      assertAllRows(scanned, (row) => row.owner === 'ten', 'scan');
      assert.match(telemetry(scanned[0]!).keyIndex.notUsed, /other files/);
    },
  );
  await t.test(
    'single RangeSession reuse and whole-file sha256/footerSha256 checks for small indexes',
    async (t) => {
      const opened = serve(t);
      const small = files.get('by-owner')!;
      assert.ok(small.length <= 65536);
      const { read } = await mount([keyIndex('by-owner', ['owner'])]);
      const res = await read({ filters: [eq('owner', 'ten')] });
      assert.equal(telemetry(res).accessPath, 'key-index');
      assert.equal(opened.filter((name) => name === 'by-owner').length, 1);

      // Bad sha256 on small index is rejected cleanly without extra requests and falls back to scan.
      clearParquetFooterCache();
      opened.length = 0;
      const { pages: badShaPages } = await mount([
        { ...keyIndex('by-owner', ['owner']), sha256: '0'.repeat(64) },
      ]);
      const scannedBadSha = await badShaPages({ filters: [eq('owner', 'ten')] });
      assertAllRows(scannedBadSha, (row) => row.owner === 'ten', 'scan');
      assert.match(telemetry(scannedBadSha[0]).keyIndex.notUsed, /integrity_mismatch/);

      // Bad footerSha256 is rejected cleanly and valid footerSha256 + etag succeed.
      clearParquetFooterCache();
      const { pages: badFooterPages } = await mount([
        { ...keyIndex('by-owner', ['owner']), footerSha256: 'f'.repeat(64) },
      ]);
      const scannedBadFooter = await badFooterPages({ filters: [eq('owner', 'ten')] });
      assertAllRows(scannedBadFooter, (row) => row.owner === 'ten', 'scan');
      assert.match(telemetry(scannedBadFooter[0]).keyIndex.notUsed, /integrity_mismatch/);

      clearParquetFooterCache();
      const footerLen = small.readUInt32LE(small.length - 8);
      const footerSha = sha256(small.subarray(small.length - 8 - footerLen, small.length - 8));
      const { read: readPinned } = await mount([
        { ...keyIndex('by-owner', ['owner']), footerSha256: footerSha, etag: '"v1"' },
      ]);
      const okPinned = await readPinned({ filters: [eq('owner', 'ten')] });
      assert.equal(telemetry(okPinned).accessPath, 'key-index');
    },
  );
  await t.test(
    'datasetKeyIndexes enforces sha256, unique columns, optional footerSha256/etag',
    () => {
      const valid = keyIndex('by-owner', ['owner']);
      const fakeCatalog: any = {
        datasets: [{ id: 'd1', alias: 'observations' }],
        extensions: {
          [KEY_INDEX_EXT]: {
            schemaVersion: 1,
            indexes: [
              valid,
              { ...valid, sha256: undefined },
              { ...valid, columns: ['owner', 'owner'] },
              { ...valid, footerSha256: 'not-hex' },
              { ...valid, etag: '   ' },
              {
                ...valid,
                columns: ['part_a', 'part_b'],
                footerSha256: 'a'.repeat(64),
                etag: '"e1"',
              },
            ],
          },
        },
      };
      const parsed = datasetKeyIndexes(fakeCatalog, 'd1');
      assert.equal(parsed.length, 2);
      assert.equal(parsed[1]!.footerSha256, 'a'.repeat(64));
      assert.equal(parsed[1]!.etag, '"e1"');
    },
  );
  await t.test(
    'locate uses objectStore when index URL matches bucket and falls back to HTTPS when missing',
    async (t) => {
      const opened = serve(t);
      const shards = PARTS.map((name, i) => ({
        url: `${BASE}/${name}`,
        sha256: sha256(files.get(name)!),
        byteSize: files.get(name)!.length,
        rowCount: COUNTS[i]!,
      }));
      const r2Gets: string[] = [];
      const r2Store = new CloudflareR2ObjectStore({
        publicBaseUrl: BASE,
        bucket: {
          head: async (k) => {
            const buf = files.get(k.replace(/^idx\//, ''));
            return buf ? { etag: '"v1"', size: buf.length } : null;
          },
          get: async (k, opts) => {
            r2Gets.push(k);
            const buf = files.get(k.replace(/^idx\//, ''));
            if (!buf) return null;
            const start = opts?.range?.offset ?? 0;
            const len = opts?.range?.length ?? buf.length - start;
            const slice = buf.subarray(start, start + len);
            return {
              etag: '"v1"',
              size: slice.length,
              arrayBuffer: async () => new Uint8Array(slice).buffer,
            };
          },
        },
      });
      const idxAt = { ...keyIndex('by-owner', ['owner']), url: `${BASE}/idx/by-owner` };
      const viaStore = await queryRemoteRows({
        shards,
        objectStore: r2Store,
        keyIndexes: [idxAt],
        filters: [{ column: 'owner', op: 'eq', value: 'ten' }],
        limit: 20,
        timeoutMs: 2000,
      });
      assert.equal(viaStore.telemetry.accessPath, 'key-index');
      assert.deepEqual(r2Gets, ['idx/by-owner']);
      assert.ok(!opened.includes('idx/by-owner'));

      // When key is absent from R2 store, fall back to HTTPS fetch of index.url cleanly.
      clearParquetFooterCache();
      opened.length = 0;
      const missingStore = new CloudflareR2ObjectStore({
        publicBaseUrl: BASE,
        bucket: { head: async () => null, get: async () => null },
      });
      const fallbackHttps = await queryRemoteRows({
        shards,
        objectStore: missingStore,
        keyIndexes: [keyIndex('by-owner', ['owner'])],
        filters: [{ column: 'owner', op: 'eq', value: 'ten' }],
        limit: 20,
        timeoutMs: 2000,
      });
      assert.equal(fallbackHttps.telemetry.accessPath, 'key-index');
      assert.ok(opened.includes('by-owner'));
    },
  );
  await t.test('aborted caller does not fall through into scan', async (t) => {
    const opened = serve(t);
    const ctrl = new AbortController();
    t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
      const name = new URL(String(input)).pathname.slice(1);
      opened.push(name);
      ctrl.abort();
      init.signal?.throwIfAborted();
      throw new Error('aborted');
    });
    opened.length = 0;
    const shards = PARTS.map((name, i) => ({
      url: `${BASE}/${name}`,
      sha256: sha256(files.get(name)!),
      byteSize: files.get(name)!.length,
      rowCount: COUNTS[i]!,
    }));
    const aborted = await queryRemoteRows({
      shards,
      keyIndexes: INDEXES(),
      filters: [{ column: 'owner', op: 'eq', value: 'ten' }],
      limit: 20,
      timeoutMs: 2000,
      signal: ctrl.signal,
    });
    assert.equal(aborted.outcome, 'interrupted');
    assert.ok(!opened.some((n) => n.startsWith('part')));
  });
});

test('a cursor continues by scanning when the index disappears between pages', async (t) => {
  let gone = false;
  serve(t, (name) => {
    if (gone && name === 'by-owner') return new Response(null, { status: 404 });
  });
  const { read } = await mount(INDEXES());
  const request = { filters: [eq('owner', 'ten')], limit: 6 };
  const first = await read(request);
  gone = true;
  clearParquetFooterCache();
  const second = await read({ ...request, cursor: first.nextCursor });
  assert.deepEqual(
    [first, second].map((page) => telemetry(page).accessPath),
    ['key-index', 'scan'],
  );
  assert.deepEqual(
    [...first.rows, ...second.rows],
    exact(rows.filter((row) => row.owner === 'ten')),
  );
  assert.equal(second.hasMore, false);
});

test('a page of large rows stops early and continues where it stopped', async (t) => {
  serve(t);
  const { pages } = await mount(INDEXES());
  const heavy = (row: Row) => row.owner === 'heavy';
  // Twelve rows of 100 KB exceed the 512 KB response budget, which fails a scan outright.
  const found = await pages({ filters: [eq('owner', 'heavy')] });
  assertAllRows(found, heavy);
  assert.deepEqual(
    found.map((page) => page.rows.length),
    [4, 4, 4],
  );
  assert.ok(
    found.every(
      (page) =>
        page.rowPositions[0] === found.slice(0, found.indexOf(page)).flatMap((p) => p.rows).length,
    ),
  );

  // The same for bytes and requests fetched, with and without a filter the index does not answer.
  const shards = PARTS.map((name, i) => ({
    url: `${BASE}/${name}`,
    sha256: sha256(files.get(name)!),
    byteSize: files.get(name)!.length,
    rowCount: [700, 0, 500, 800][i]!,
  }));
  for (const extra of [[], [{ column: 'n', op: 'gte' as const, value: 0 }]]) {
    for (const budget of [{ maxBytesFetched: 400_000 }, { maxRequests: extra.length ? 20 : 9 }]) {
      const owner = 'maxRequests' in budget ? 'many' : 'heavy';
      const got: unknown[] = [];
      let reads = 0;
      for (let offset: number | undefined = 0; offset !== undefined; reads++) {
        const page = await queryRemoteRows({
          shards,
          keyIndexes: INDEXES(),
          filters: [{ column: 'owner', op: 'eq', value: owner }, ...extra],
          limit: 100,
          offset,
          timeoutMs: 10_000,
          ...budget,
        });
        assert.equal(
          page.telemetry.accessPath,
          'key-index',
          String(page.telemetry.keyIndex?.notUsed),
        );
        assert.ok(page.rows.length > 0);
        got.push(...page.rows);
        offset = page.nextOffset;
      }
      assert.ok(reads > 2, `${JSON.stringify(budget)} took ${reads} reads`);
      assert.deepEqual(got, exact(rows.filter((row) => row.owner === owner)));
    }
  }
});

test('a canceled read stops without scanning, and a slow one keeps the rows it has', async (t) => {
  // Before the first row, and once the rows of earlier row groups are ready.
  for (const file of ['part0', 'part3']) {
    const canceled = new AbortController();
    const opened = serve(t, (name, start) => {
      if (name === file && (file === 'part0' || start < 50_000)) canceled.abort();
    });
    const { read } = await mount(INDEXES());
    const result = await read({ filters: [eq('owner', 'many')], limit: 100 }, canceled.signal);
    assert.deepEqual(
      [result.outcome, result.rows, telemetry(result).accessPath],
      ['interrupted', [], 'key-index'],
    );
    assert.equal(opened.filter((name) => name === 'part0').length > 1, file === 'part3');
    t.mock.restoreAll();
  }

  const real = Date.now;
  let late = 0;
  t.mock.method(Date, 'now', () => real() + late);
  serve(t, (name, start) => {
    if (name === 'part3' && start < 50_000) late = 60_000;
  });
  const slow = await (await mount(INDEXES())).read({ filters: [eq('owner', 'many')], limit: 100 });
  assert.equal(slow.outcome, 'more');
  assert.ok(slow.nextCursor && slow.rows.length > 0 && slow.rows.length < 100);
  assert.deepEqual(
    slow.rows,
    exact(rows.filter((row) => row.owner === 'many').slice(0, slow.rows.length)),
  );
});

test('a point lookup tells one match from several through the index', async (t) => {
  serve(t);
  const { read } = await mount(INDEXES());
  const one = await read({ pointLookup: { id: rows[42]!.id } });
  assert.deepEqual(
    [one.outcome, one.rows, telemetry(one).accessPath],
    ['complete', exact([rows[42]!]), 'key-index'],
  );
  const several = await read({ pointLookup: { owner: 'ten' } });
  assert.deepEqual([several.outcome, several.rows, several.total], ['ambiguous', [], undefined]);
  const none = await read({ pointLookup: { id: 'none' } });
  assert.deepEqual([none.outcome, none.rows], ['exhausted_empty', []]);
});

test('withheld columns stay withheld on the indexed path', async (t) => {
  const opened = serve(t);
  const { read } = await mount(INDEXES(), { disclosed: ['id', 'kind'] });
  await assert.rejects(read({ filters: [eq('owner', 'ten')] }), { code: 'disclosure_refused' });
  assert.deepEqual(opened, []);
  const page = await read({ filters: [eq('id', rows[0]!.id)] });
  assert.equal(telemetry(page).accessPath, 'key-index');
  assert.deepEqual(page.rows, [{ id: rows[0]!.id, kind: rows[0]!.kind }]);
});

test('plain offsets count the rows in the files, not the catalog', async (t) => {
  serve(t);
  const { pages } = await mount([], { counts: [690, 0, 510, 900] });
  assert.deepEqual(
    (await pages({ limit: 100 })).flatMap((page) => page.rows),
    exact(rows),
  );
});

test('a followed link shows a page cut to one large row and where it continues', async (t) => {
  serve(t);
  const indexed = await mount(INDEXES());
  const huge = rows.filter((row) => row.owner === 'huge');
  const first = await indexed.follow('huge');
  assert.deepEqual([first.status, first.records], ['multiple', exact(huge.slice(0, 1))]);
  const second = await indexed.follow('huge', first.cursor);
  assert.deepEqual(
    [second.status, second.records, second.cursor],
    ['multiple', exact(huge.slice(1)), undefined],
  );
  for (const [owner, status] of [
    ['ten', 'multiple'],
    [rows[2]!.owner!, 'singular'],
    ['nobody', 'missing'],
  ]) {
    const followed = await indexed.follow(owner!);
    const expected = exact(rows.filter((row) => row.owner === owner));
    assert.deepEqual(
      [followed.status, followed.records, followed.cursor],
      [status, expected, undefined],
    );
  }
  const warned = warnings(t);
  const wrong = keyIndex('wrong-rows', ['owner']);
  await (await mount([{ ...wrong, url: `${wrong.url}?followed` }])).follow('ten');
  assert.equal(warned.length, 1);
});

test('each index and reason is logged once, within a bounded memory', async (t) => {
  serve(t);
  const warned = warnings(t);
  const lookup = async (n: number) => {
    const index = { ...keyIndex('absent', ['at']), url: `${BASE}/absent?${n}` };
    const page = await query('clock', [50], 'at', { $number: '1' }, { keyIndexes: [index] });
    assert.equal(page.telemetry.keyIndex!.notUsed, 'remote_incomplete');
  };
  for (let n = 0; n <= 100; n++) await lookup(n);
  assert.equal(warned.length, 101);
  await lookup(100);
  assert.equal(warned.length, 101);
  await lookup(0); // Forgotten once a hundred others were logged.
  assert.equal(warned.length, 102);
});

test('a point lookup cut short is scanned, never paged', async (t) => {
  const real = Date.now;
  let late = 0;
  t.mock.method(Date, 'now', () => real() + late);
  serve(t, (name) => {
    if (name === 'part3') late = 6000;
  });
  const { read } = await mount(INDEXES());
  const found = await read({ pointLookup: { owner: 'many', tag: 'only' } });
  assert.deepEqual(
    [found.outcome, found.rows, found.hasMore],
    ['complete', exact([rows[4]!]), false],
  );
  assert.deepEqual([found.nextCursor, telemetry(found).accessPath], [undefined, 'scan']);
});

test('a page cut short before its filters are done reports no total', async (t) => {
  serve(t);
  const { pages } = await mount(INDEXES());
  const found = await pages({
    filters: [eq('owner', 'heavy'), { column: 'n', op: 'gte', value: 0 }],
    limit: 100,
  });
  assertAllRows(found, (row) => row.owner === 'heavy');
  assert.ok(found.length > 1);
  assert.ok(found.slice(0, -1).every((page) => page.hasMore && page.total === undefined));
});

test('a page states a total only when every match was counted', async (t) => {
  serve(t);
  const many = { filters: [eq('owner', 'many')], limit: 7 };
  const byPart = { filters: [eq('part_a', 'p4')], limit: 7 };
  const inPart = rows.filter((row) => row.part_a === 'p4').length;
  assert.ok(inPart > 8);
  for (const indexes of [INDEXES(), []]) {
    const { read, pages } = await mount(indexes);
    const [first, ...rest] = await pages(many);
    // 132 rows match. A page of 7 stops at the eighth, which is not a count.
    assert.deepEqual([first!.returned, first!.hasMore, first!.total], [7, true, undefined]);
    assert.equal(rest.at(-1)!.total, 132);
    const sorted = await read({ ...many, sort: [{ column: 'n', direction: 'desc' }] });
    assert.deepEqual([sorted.returned, sorted.hasMore, sorted.total], [7, true, 132]);
    // The index reads every candidate for the first half of a two-part key, so it has counted them.
    assert.equal((await read(byPart)).total, indexes.length ? inPart : undefined);
  }
});

test('a stalled response ends in time, with or without an index or a caller signal', async (t) => {
  // Node does not stay up for AbortSignal.timeout alone, as a server would.
  const running = setInterval(() => {}, 1000);
  t.after(() => clearInterval(running));
  // Headers and some bytes arrive, then nothing until the request is aborted.
  const stall = (names: string[]) => {
    clearParquetFooterCache();
    const asked: { name: string; at: number }[] = [];
    const started = Date.now();
    t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
      const name = new URL(String(input)).pathname.slice(1);
      asked.push({ name, at: Date.now() - started });
      const bytes = files.get(name)!;
      const [, start, end] = /^bytes=(\d+)-(\d+)$/
        .exec(new Headers(init.headers).get('range')!)!
        .map(Number);
      const headers = { etag: '"v1"', 'content-range': `bytes ${start}-${end}/${bytes.length}` };
      if (!names.includes(name))
        return new Response(bytes.subarray(start, end! + 1) as unknown as BodyInit, {
          status: 206,
          headers,
        });
      return new Response(
        new ReadableStream({
          start(body) {
            body.enqueue(bytes.subarray(start, start! + 1));
            init.signal!.addEventListener('abort', () => body.error(init.signal!.reason));
          },
        }),
        { status: 206, headers },
      );
    });
    return { asked, elapsed: () => Date.now() - started };
  };
  const read = (keyIndexes: KeyIndex[], timeoutMs = 1200) =>
    queryRemoteRows({
      shards: PARTS.map((name, i) => shardOf(name, COUNTS[i]!)),
      keyIndexes,
      limit: 20,
      timeoutMs,
      filters: [{ column: 'owner', op: 'eq', value: 'ten' }],
    });
  // The index gets a third of the limit, then the scan still runs.
  const index = stall(['by-owner']);
  const scanned = await read(INDEXES());
  assert.deepEqual([scanned.rows.length, scanned.telemetry.accessPath], [10, 'scan']);
  const waited = index.asked.find(({ name }) => name === 'part0')!.at;
  assert.ok(waited >= 390 && waited < 700, `the scan began after ${waited} ms`);

  const data = stall(['part0']);
  assert.equal((await read([])).outcome, 'interrupted');
  assert.ok(data.elapsed() < 1500);

  // Both stages stall: the index gives up halfway, and together they end within the caller timeout.
  const both = stall(['part0']);
  assert.equal((await read(INDEXES(), 2400)).outcome, 'interrupted');
  const began = both.asked.filter(({ name }) => name === 'part0').at(-1)!.at;
  assert.ok(began >= 1190 && began < 1700, `the scan began after ${began} ms`);
  assert.ok(both.elapsed() < 2750, `ended after ${both.elapsed()} ms`);

  // The same limits hold for callers of the scan itself, and for a store that only obeys its signal.
  const shards = [shardOf('part0', 700)];
  const direct = stall(['part0']);
  assert.equal(
    (await queryRemoteParquetShards({ shards, limit: 1, deadline: Date.now() + 300 })).outcome,
    'interrupted',
  );
  assert.ok(direct.elapsed() >= 290 && direct.elapsed() < 600);
  const objectStore = {
    head: async () => ({ etag: 'v1' }),
    getBytes: (_key: string, { signal }: { signal?: AbortSignal } = {}) =>
      new Promise<Uint8Array>((_, reject) => {
        signal!.addEventListener('abort', () =>
          reject(new ViewerError('read_interrupted', 'stopped', 408)),
        );
      }),
  };
  const stored = await queryRemoteRows({
    shards: [{ ...shards[0]!, objectKey: 'part0' }],
    objectStore,
    keyIndexes: [],
    limit: 1,
    timeoutMs: 300,
  });
  assert.equal(stored.outcome, 'interrupted');
  // The R2 binding ignores the signal, and the store then throws the signal's own reason.
  const bucket = {
    head: async () => ({ etag: 'v1', size: shards[0]!.byteSize }),
    get: () =>
      new Promise<any>((done) =>
        setTimeout(done, 400, { arrayBuffer: async () => new ArrayBuffer(0) }),
      ),
  };
  const bound = await queryRemoteRows({
    shards: [{ ...shards[0]!, objectKey: 'part0' }],
    objectStore: new CloudflareR2ObjectStore({ bucket }),
    keyIndexes: [],
    limit: 1,
    timeoutMs: 300,
  });
  assert.deepEqual([bound.outcome, bound.errorCode], ['interrupted', 'read_interrupted']);
});

test('pages of a file without an offset index are found by their headers', async (t) => {
  const opened = serve(t);
  const text: string[] = JSON.parse(String(files.get('text.json')));
  const got: string[] = [];
  for (let offset: number | undefined = 0; offset !== undefined;) {
    opened.length = 0;
    const page = await query('tall', [1500], 'key', 'k', { offset });
    assert.equal(page.telemetry.accessPath, 'key-index');
    got.push(...page.rows.map((row) => row.text as string));
    offset = page.nextOffset;
  }
  assert.deepEqual(got, text);

  // The twin's own offset index says where each page is.
  const bytes = files.get('twin0')!;
  const column = parquetMetadata(new Uint8Array(bytes).buffer).row_groups[0]!.columns[2]!;
  const index = Number(column.offset_index_offset);
  const { page_locations: pages } = readOffsetIndex(
    reader(bytes.subarray(index, index + column.offset_index_length!)),
  );
  assert.ok(pages.length > 5);
  const read = async (start: number, length: number) => bytes.subarray(start, start + length);
  for (const [i, { first_row_index }] of pages.entries())
    assert.deepEqual(await walkPages(read, column, Number(first_row_index)), pages.slice(0, i + 1));
});

test('large footers are opened one at a time and bounded in the cache', async (t) => {
  const opened = serve(t);
  assert.ok(files.get('wide0')!.readUInt32LE(files.get('wide0')!.length - 8) > 512 * 1024);
  const found = await query('wide', [300, 300], 'key', 'k', { offset: 290, limit: 20 });
  assert.deepEqual(
    found.rows.map((row: any) => Number(row.n.$number)),
    [...Array(10).keys()].map((n) => n + 290).concat([...Array(10).keys()]),
  );
  assert.equal(found.telemetry.accessPath, 'key-index');
  assert.deepEqual(
    opened.filter((name, i) => name !== opened[i - 1]),
    ['wide-index', 'wide0', 'wide1'],
  );

  clearParquetFooterCache();
  const footer = (footerLen: number) => ({ footerLen }) as CachedParquetFooter;
  for (const name of ['a', 'b', 'c']) setCachedParquetFooter(name, '', 1, footer(3 * 1024 * 1024));
  assert.deepEqual(
    ['a', 'b', 'c'].map((name) => !!getCachedParquetFooter(name, '', 1)),
    [false, true, true],
  );
  setCachedParquetFooter('huge', '', 1, footer(9 * 1024 * 1024));
  assert.deepEqual(
    ['b', 'c', 'huge'].map((name) => !!getCachedParquetFooter(name, '', 1)),
    [false, false, true],
  );
});

test('a live file never uses an index or a cataloged row count', async (t) => {
  const opened = serve(t);
  const { pages } = await mount(INDEXES(), { sourceMode: 'live_external' });
  assertAllRows(
    await pages({ filters: [eq('owner', 'ten')] }),
    (row) => row.owner === 'ten',
    'scan',
  );
  assert.ok(!opened.includes('by-owner'));

  const [version, representation] = [
    { id: 'v', retention: 'present' },
    {
      id: 'r',
      version: 'v',
      availability: 'available',
      location: `${BASE}/part0`,
      byteSize: 9,
      rowCount: 700,
    },
  ];
  const shards = async (extra: object) => {
    const resolved = await resolveVersionInputCached({
      snapshot: {
        catalog: { versions: [version], representations: [{ ...representation, ...extra }] },
      } as any,
      binding: { datasetId: 'd', versionId: 'v', representationId: 'r' },
      lockSha256: '',
      lockPinsByPath: new Map(),
      catalogDirectory: '/',
      permittedRoots: [],
      shardCache: new Map(),
    });
    return resolved.kind === 'remote' && resolved.remoteShards.map(({ rowCount }) => rowCount);
  };
  const members = [
    { path: `${BASE}/part0`, rowCount: 700 },
    { path: `${BASE}/part2`, rowCount: 500 },
  ];
  assert.deepEqual([await shards({}), await shards({ members })], [[700], [700, 500]]);
  assert.deepEqual(
    [
      await shards({ sourceMode: 'live_external' }),
      await shards({ sourceMode: 'live_external', members }),
    ],
    [[undefined], [undefined, undefined]],
  );
});

function sealedIndex(name: string, columns: string[], totalRows: number): KeyIndex {
  const bytes = files.get(name)!;
  const flen = bytes.readUInt32LE(bytes.length - 8);
  const footerSha256 = sha256(bytes.subarray(bytes.length - 8 - flen, bytes.length - 8));
  return {
    ...keyIndex(name, columns),
    rows: totalRows,
    ...(bytes.length > 65536 ? { footerSha256 } : {}),
  };
}

test('pure-match row groups are skipped in O(1) for deep offset without fetching skipped data ranges', async (t) => {
  const requests: Array<{ name: string; start: number; end: number }> = [];
  clearParquetFooterCache();
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const name = new URL(String(input)).pathname.slice(1);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/
      .exec(new Headers(init.headers).get('range')!)!
      .map(Number);
    requests.push({ name, start: start!, end: end! });
    const bytes = files.get(name)!;
    return new Response(bytes.subarray(start, end! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  });

  const shards = [shardOf('hot-pure0', 6_000), shardOf('hot-pure1', 6_000)];
  const index = sealedIndex('hot-pure-index', ['key'], 12_000);
  const indexBytes = files.get('hot-pure-index')!;
  const indexMeta = parquetMetadata(new Uint8Array(indexBytes).buffer);
  // Precompute byte ranges of pure-match RGs 1..8 (the 8 groups strictly before offset 8,500).
  const skippedRanges = indexMeta.row_groups.slice(1, 9).map((rg) => {
    const posMeta = rg.columns[1]!.meta_data!;
    const start = Number(posMeta.dictionary_page_offset || posMeta.data_page_offset);
    return { start, end: start + Number(posMeta.total_compressed_size) };
  });

  // 1) lateMaterialize path via queryRemoteRows (key-index lookup requests only __row_pos).
  const deep = await queryRemoteRows({
    shards,
    keyIndexes: [index],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 8_500,
    limit: 20,
    timeoutMs: 10_000,
  });
  assert.equal(deep.telemetry.accessPath, 'key-index', String(deep.telemetry.keyIndex?.notUsed));
  assert.deepEqual(
    deep.rows.map((r: any) => Number(r.n.$number)),
    Array.from({ length: 20 }, (_, i) => 9_500 + i),
  );
  assert.equal(deep.hasMore, true);
  // Exclude the single initial openShard tail probe (which always ends at fileSize - 1).
  const indexDataRequests = requests.filter(
    (req) => req.name === 'hot-pure-index' && req.end !== indexBytes.length - 1,
  );
  for (const r of skippedRanges) {
    assert.equal(
      indexDataRequests.some((req) => req.start < r.end && req.end >= r.start),
      false,
      `skipped pure-match RG range [${r.start}, ${r.end}) must never be fetched (requests: ${JSON.stringify(indexDataRequests)})`,
    );
  }

  // 2) Direct queryRemoteParquetShards check verifies exact telemetry (rowGroupsPruned vs rowGroupsScanned).
  const direct = await queryRemoteParquetShards({
    shards: [{ ...shardOf('hot-pure-index', 12_000) }],
    columns: ['__row_pos'],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 8_500,
    limit: 20,
    deadline: Date.now() + 10_000,
  });
  assert.deepEqual(
    direct.rows.map((r: any) => Number(r.__row_pos.$number)),
    Array.from({ length: 20 }, (_, i) => 9_500 + i),
  );
  assert.equal(direct.telemetry.rowGroupsScanned, 1);
  // RG 0 ('aaa'), RG 1..8 ('hot' skipped in O(1)), RG 11 ('zzz') pruned; only RG 9 scanned.
  assert.equal(direct.telemetry.rowGroupsPruned, 10);

  // 3) Offset strictly past all matches skips every pure-match RG without scanning any data.
  const past = await queryRemoteParquetShards({
    shards: [shardOf('hot-pure-index', 12_000)],
    columns: ['__row_pos'],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 10_500,
    limit: 20,
    deadline: Date.now() + 10_000,
  });
  assert.deepEqual(
    [past.outcome, past.rows, past.total, past.hasMore],
    ['exhausted_empty', [], 10_000, false],
  );
  assert.equal(past.telemetry.rowGroupsScanned, 0);
  assert.equal(past.telemetry.rowGroupsPruned, 12);

  // 4) Non-lateMaterialize path (projecting only the filter column) also skips pure-match RGs in O(1).
  const directKeyOnly = await queryRemoteParquetShards({
    shards: [shardOf('hot-pure-index', 12_000)],
    columns: ['key'],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 8_500,
    limit: 10,
    deadline: Date.now() + 10_000,
  });
  assert.equal(directKeyOnly.rows.length, 10);
  assert.ok(directKeyOnly.rows.every((r) => r.key === 'hot'));
  assert.equal(directKeyOnly.telemetry.rowGroupsScanned, 1);
  // Stops early at RG 9 before inspecting RG 10 or RG 11 ('zzz'): RG 0 + RGs 1..8 pruned = 9.
  assert.equal(directKeyOnly.telemetry.rowGroupsPruned, 9);
});

test('pure-match pages inside a mixed single-RG shard are skipped without decoding skipped pages', async (t) => {
  const requests: Array<{ name: string; start: number; end: number }> = [];
  clearParquetFooterCache();
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const name = new URL(String(input)).pathname.slice(1);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/
      .exec(new Headers(init.headers).get('range')!)!
      .map(Number);
    requests.push({ name, start: start!, end: end! });
    const bytes = files.get(name)!;
    return new Response(bytes.subarray(start, end! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  });

  const deep = await queryRemoteParquetShards({
    shards: [shardOf('hot-pages0', 4_000)],
    columns: ['n'],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 2_850,
    limit: 10,
    deadline: Date.now() + 10_000,
  });
  assert.deepEqual(
    deep.rows.map((r: any) => Number(r.n.$number)),
    Array.from({ length: 10 }, (_, i) => 2_850 + i),
  );
  assert.equal(deep.hasMore, true);
  assert.ok(
    deep.telemetry.pagesPruned >= 14,
    `expected >= 14 pruned pages, got ${deep.telemetry.pagesPruned}`,
  );
  // Confirm page 0 of filter column 'key' was never fetched for the skipped rows (excluding initial 64 KiB tail probe).
  const bytes = files.get('hot-pages0')!;
  const meta = parquetMetadata(new Uint8Array(bytes).buffer);
  const kCol = meta.row_groups[0]!.columns[0]!;
  const oi = readOffsetIndex(
    reader(
      bytes.subarray(
        Number(kCol.offset_index_offset),
        Number(kCol.offset_index_offset) + kCol.offset_index_length!,
      ),
    ),
  );
  const page0Start = Number(oi.page_locations[0]!.offset);
  const page0End = page0Start + Number(oi.page_locations[0]!.compressed_page_size);
  assert.equal(
    requests.some(
      (req) =>
        req.name === 'hot-pages0' &&
        req.end !== bytes.length - 1 &&
        req.start < page0End &&
        req.end >= page0Start,
    ),
    false,
    `page 0 of filter column key must not be fetched when skipped (requests: ${JSON.stringify(requests)})`,
  );
});

test('planted negative control: mixed, null_count > 0, missing, inexact, float, and partial filters are never skipped', async (t) => {
  serve(t);
  // Real Parquet file where min_value === max_value === 'hot' in every RG, yet null_count > 0.
  const withNulls = await queryRemoteParquetShards({
    shards: [shardOf('hot-nulls0', 2_000)],
    columns: ['n'],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 1_100,
    limit: 10,
    deadline: Date.now() + 10_000,
  });
  const expectedNonNull = Array.from({ length: 2_000 }, (_, i) => i)
    .filter((i) => i % 5 !== 0)
    .slice(1_100, 1_110);
  assert.deepEqual(
    withNulls.rows.map((r: any) => Number(r.n.$number)),
    expectedNonNull,
  );
  assert.ok(
    withNulls.telemetry.rowGroupsScanned === 3,
    `expected 3 null-bearing RGs scanned before early exit, got ${withNulls.telemetry.rowGroupsScanned}`,
  );
  assert.equal(withNulls.telemetry.rowGroupsPruned, 0);
  const withNullsTail = await queryRemoteParquetShards({
    shards: [shardOf('hot-nulls0', 2_000)],
    columns: ['n'],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 1_300,
    limit: 10,
    deadline: Date.now() + 10_000,
  });
  assert.deepEqual(
    withNullsTail.rows.map((r: any) => Number(r.n.$number)),
    Array.from({ length: 2_000 }, (_, i) => i)
      .filter((i) => i % 5 !== 0)
      .slice(1_300, 1_310),
  );
  assert.equal(withNullsTail.telemetry.rowGroupsScanned, 4);
  assert.equal(withNullsTail.telemetry.rowGroupsPruned, 0);

  // Mixed row groups (min < target < max) via existing 'zips' fixture (750 exact '20001' rows across 6 RGs) must scan every mixed RG.
  const mixed = await queryRemoteParquetShards({
    shards: [shardOf('zips0', 6_000)],
    columns: ['n'],
    filters: [{ column: 'zip', op: 'eq', value: '20001' }],
    offset: 500,
    limit: 10,
    deadline: Date.now() + 10_000,
  });
  assert.equal(mixed.rows.length, 10);
  assert.equal(mixed.telemetry.rowGroupsPruned, 0);

  // Direct guard matrix on rowGroupPurelyMatchesEq.
  const makeNode = (name: string, type: string, extra: Record<string, unknown> = {}): any => ({
    element: { name, type, repetition_type: 'OPTIONAL', ...extra },
    children: [],
  });
  const makeRg = (col: string, stats: Record<string, unknown> | undefined): any => ({
    num_rows: 100n,
    columns: [{ meta_data: { path_in_schema: [col], statistics: stats } }],
  });
  const strNode = makeNode('k', 'BYTE_ARRAY', { converted_type: 'UTF8' });
  const fltNode = makeNode('f', 'DOUBLE');
  const decNode = makeNode('d', 'INT64', { converted_type: 'DECIMAL', scale: 2, precision: 10 });
  const bNode = makeNode('b', 'INT64');
  const colMap = new Map<string, any>([
    ['k', strNode],
    ['f', fltNode],
    ['d', decNode],
    ['b', bNode],
  ]);
  const pureStats = {
    min_value: 'hot',
    max_value: 'hot',
    null_count: 0n,
    is_min_value_exact: true,
    is_max_value_exact: true,
  };

  assert.equal(
    rowGroupPurelyMatchesEq(makeRg('k', pureStats), colMap, [
      { column: 'k', op: 'eq', value: 'hot' },
    ]),
    true,
  );
  assert.equal(
    rowGroupPurelyMatchesEq(makeRg('k', { ...pureStats, null_count: 1n }), colMap, [
      { column: 'k', op: 'eq', value: 'hot' },
    ]),
    false,
  );
  assert.equal(
    rowGroupPurelyMatchesEq(makeRg('k', { ...pureStats, null_count: undefined }), colMap, [
      { column: 'k', op: 'eq', value: 'hot' },
    ]),
    false,
  );
  assert.equal(
    rowGroupPurelyMatchesEq(makeRg('k', { ...pureStats, min_value: 'aaa' }), colMap, [
      { column: 'k', op: 'eq', value: 'hot' },
    ]),
    false,
  );
  assert.equal(
    rowGroupPurelyMatchesEq(makeRg('k', { ...pureStats, is_min_value_exact: false }), colMap, [
      { column: 'k', op: 'eq', value: 'hot' },
    ]),
    false,
  );
  assert.equal(
    rowGroupPurelyMatchesEq(makeRg('k', { ...pureStats, is_max_value_exact: false }), colMap, [
      { column: 'k', op: 'eq', value: 'hot' },
    ]),
    false,
  );
  assert.equal(
    rowGroupPurelyMatchesEq(makeRg('k', undefined), colMap, [
      { column: 'k', op: 'eq', value: 'hot' },
    ]),
    false,
  );
  assert.equal(
    rowGroupPurelyMatchesEq(makeRg('f', { min_value: 5, max_value: 5, null_count: 0n }), colMap, [
      { column: 'f', op: 'eq', value: 5 },
    ]),
    false,
  );
  assert.equal(
    rowGroupPurelyMatchesEq(
      makeRg('d', { min_value: 500n, max_value: 500n, null_count: 0n }),
      colMap,
      [{ column: 'd', op: 'eq', value: '5.00' }],
    ),
    false,
  );
  assert.equal(
    rowGroupPurelyMatchesEq(makeRg('k', pureStats), colMap, [
      { column: 'k', op: 'eq', value: null },
    ]),
    false,
  );
  assert.equal(
    rowGroupPurelyMatchesEq(makeRg('k', pureStats), colMap, [
      { column: 'k', op: 'ne', value: 'other' },
    ]),
    false,
  );
  // Multi-column partial match: k is pure, b is mixed.
  const twoColRg: any = {
    num_rows: 100n,
    columns: [
      { meta_data: { path_in_schema: ['k'], statistics: pureStats } },
      {
        meta_data: {
          path_in_schema: ['b'],
          statistics: { min_value: 0n, max_value: 9n, null_count: 0n },
        },
      },
    ],
  };
  assert.equal(
    rowGroupPurelyMatchesEq(twoColRg, colMap, [
      { column: 'k', op: 'eq', value: 'hot' },
      { column: 'b', op: 'eq', value: 5n },
    ]),
    false,
  );
  assert.equal(
    rowGroupPurelyMatchesEq(twoColRg, colMap, [
      { column: 'k', op: 'eq', value: 'hot' },
      { column: 'b', op: 'gte', value: 0n },
    ]),
    false,
  );
});

test('deep offset exhausting LOOKUP_BUDGET or FIND_TIME fails fast instead of falling back to full scan', async (t) => {
  const shards = [shardOf('hot-budget0', 4_000), shardOf('hot-budget1', 4_000)];
  const budgetIndex = sealedIndex('hot-budget-index', ['key'], 8_000);

  // 1) Exhaust LOOKUP_BUDGET.maxRequests (64) on an opened, verified key index at deep offset.
  const opened = serve(t);
  const warned = warnings(t);
  const exhausted = await queryRemoteRows({
    shards,
    keyIndexes: [budgetIndex],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 7_500,
    limit: 20,
    timeoutMs: 10_000,
  });
  assert.equal(exhausted.outcome, 'incomplete');
  assert.equal(exhausted.errorCode, 'deep_offset_unsupported');
  assert.deepEqual(exhausted.rows, []);
  assert.equal(exhausted.telemetry.accessPath, 'key-index');
  assert.equal(
    opened.some((n) => n.startsWith('hot-budget') && n !== 'hot-budget-index'),
    false,
    'must never scan base shards',
  );
  assert.equal(warned.length, 0);

  // 2) Exhaust FIND_TIME after index opens and verifies at deep offset.
  t.mock.restoreAll();
  const realNow = Date.now;
  let clockOffset = 0;
  let indexRequests = 0;
  t.mock.method(Date, 'now', () => realNow() + clockOffset);
  const timedOpened = serve(t, (name) => {
    if (name === 'hot-budget-index' && ++indexRequests >= 2) clockOffset = 60_000;
  });
  const timedOut = await queryRemoteRows({
    shards,
    keyIndexes: [budgetIndex],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 500,
    limit: 20,
    timeoutMs: 1_500,
  });
  assert.equal(timedOut.outcome, 'incomplete');
  assert.equal(timedOut.errorCode, 'deep_offset_unsupported');
  assert.equal(timedOut.telemetry.accessPath, 'key-index');
  assert.equal(
    timedOpened.some((n) => n !== 'hot-budget-index'),
    false,
    'must never scan base shards on FIND_TIME exhaustion',
  );

  // 3) Mid-body timeout abort after FIND_TIME expires fails fast with deep_offset_unsupported.
  t.mock.restoreAll();
  let bodyClock = 0;
  let bodyReqs = 0;
  t.mock.method(Date, 'now', () => realNow() + bodyClock);
  const bodyTimeoutOpened = serve(t, (name) => {
    if (name === 'hot-budget-index' && ++bodyReqs >= 3) {
      bodyClock = 1_000;
      throw new ViewerError(
        'read_interrupted',
        'Remote Range body interrupted: The operation was aborted due to timeout',
        408,
      );
    }
  });
  const bodyTimedOut = await queryRemoteRows({
    shards,
    keyIndexes: [budgetIndex],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 500,
    limit: 20,
    timeoutMs: 1_500,
  });
  assert.equal(bodyTimedOut.outcome, 'incomplete');
  assert.equal(bodyTimedOut.errorCode, 'deep_offset_unsupported');
  assert.equal(bodyTimedOut.telemetry.accessPath, 'key-index');
  assert.equal(
    bodyTimeoutOpened.some((n) => n !== 'hot-budget-index'),
    false,
  );

  // 3b) Generic AbortError when the local FIND_TIME timer actually fires also fails fast.
  t.mock.restoreAll();
  clearParquetFooterCache();
  let genericReqs = 0;
  const genericOpened: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const name = new URL(String(input)).pathname.slice(1);
    genericOpened.push(name);
    if (name === 'hot-budget-index' && ++genericReqs >= 3) {
      await new Promise<never>((_, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('This operation was aborted', 'AbortError')),
        );
      });
    }
    const bytes = files.get(name)!;
    const [, start, end] = /^bytes=(\d+)-(\d+)$/
      .exec(new Headers(init.headers).get('range')!)!
      .map(Number);
    return new Response(bytes.subarray(start, end! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  });
  const genericTimedOut = await queryRemoteRows({
    shards,
    keyIndexes: [budgetIndex],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 500,
    limit: 20,
    timeoutMs: 180,
  });
  assert.equal(genericTimedOut.outcome, 'incomplete');
  assert.equal(genericTimedOut.errorCode, 'deep_offset_unsupported');
  assert.equal(genericTimedOut.telemetry.accessPath, 'key-index');
  assert.equal(
    genericOpened.some((n) => n !== 'hot-budget-index'),
    false,
  );

  // 3b2) The same when the read's own timer fires just before the FIND_TIME timer and the clock's deadline.
  t.mock.restoreAll();
  clearParquetFooterCache();
  let earlyReqs = 0;
  let stoppedAt: number | undefined;
  t.mock.method(Date, 'now', () => stoppedAt ?? realNow());
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => realTimeout(ms + 2_000));
  const earlyOpened: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const name = new URL(String(input)).pathname.slice(1);
    earlyOpened.push(name);
    if (name === 'hot-budget-index' && ++earlyReqs >= 3) {
      stoppedAt = realNow();
      await new Promise<never>((_, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('This operation was aborted', 'AbortError')),
        );
      });
    }
    const bytes = files.get(name)!;
    const [, start, end] = /^bytes=(\d+)-(\d+)$/
      .exec(new Headers(init.headers).get('range')!)!
      .map(Number);
    return new Response(bytes.subarray(start, end! + 1) as unknown as BodyInit, {
      status: 206,
      headers: { etag: '"v1"', 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  });
  const earlyTimedOut = await queryRemoteRows({
    shards,
    keyIndexes: [budgetIndex],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 500,
    limit: 20,
    timeoutMs: 600,
  });
  assert.equal(earlyTimedOut.errorCode, 'deep_offset_unsupported');
  assert.equal(
    earlyOpened.some((n) => n !== 'hot-budget-index'),
    false,
  );

  // 3c) Pre-deadline transient upstream socket timeout is NOT misclassified as deep_offset_unsupported.
  t.mock.restoreAll();
  let socketReqs = 0;
  serve(t, (name) => {
    if (name === 'hot-budget-index' && ++socketReqs >= 3) {
      throw new ViewerError(
        'read_interrupted',
        'Remote Range request failed: upstream socket timed out',
        502,
      );
    }
  });
  const socketTimedOut = await queryRemoteRows({
    shards,
    keyIndexes: [budgetIndex],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 500,
    limit: 5,
    timeoutMs: 10_000,
  });
  assert.equal(socketTimedOut.telemetry.accessPath, 'scan');
  assert.equal(socketTimedOut.rows.length, 5);

  // 4) Negative controls: offset=0 timeout, !inOrder at offset > 0, missing index (404), and transient 502 mid-lookup still fall back to scan().
  t.mock.restoreAll();
  let zeroOffsetClock = 0;
  let zeroOffsetReqs = 0;
  t.mock.method(Date, 'now', () => realNow() + zeroOffsetClock);
  serve(t, (name) => {
    if (name === 'hot-budget-index' && ++zeroOffsetReqs >= 2) zeroOffsetClock = 4_000;
  });
  const zeroOffset = await queryRemoteRows({
    shards,
    keyIndexes: [budgetIndex],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 0,
    limit: 5,
    timeoutMs: 10_000,
  });
  assert.equal(zeroOffset.telemetry.accessPath, 'scan');
  assert.equal(zeroOffset.rows.length, 5);

  // P1 negative control: !inOrder query (extra uncovered filter `n >= 0`) at offset > 0 passes offset=0
  // into locate(), so exhausting LOOKUP_BUDGET must still fall back to scan() for Page-2 cursor continuity.
  t.mock.restoreAll();
  serve(t);
  const notInOrder = await queryRemoteRows({
    shards,
    keyIndexes: [budgetIndex],
    filters: [
      { column: 'key', op: 'eq', value: 'hot' },
      { column: 'n', op: 'gte', value: 0 },
    ],
    offset: 20,
    limit: 5,
    timeoutMs: 10_000,
  });
  assert.equal(notInOrder.telemetry.accessPath, 'scan');
  assert.deepEqual(
    notInOrder.rows.map((r: any) => Number(r.n.$number)),
    [20, 21, 22, 23, 24],
  );

  t.mock.restoreAll();
  serve(t, (name) => {
    if (name === 'hot-budget-index') return new Response(null, { status: 404 });
  });
  const missingIndex = await queryRemoteRows({
    shards,
    keyIndexes: [budgetIndex],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 500,
    limit: 5,
    timeoutMs: 10_000,
  });
  assert.equal(missingIndex.telemetry.accessPath, 'scan');
  assert.equal(missingIndex.rows.length, 5);

  t.mock.restoreAll();
  let transientHits = 0;
  serve(t, (name) => {
    if (name === 'hot-budget-index' && ++transientHits >= 2) {
      throw new Error('simulated connection reset');
    }
  });
  const transient = await queryRemoteRows({
    shards,
    keyIndexes: [budgetIndex],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 500,
    limit: 5,
    timeoutMs: 10_000,
  });
  assert.equal(transient.telemetry.accessPath, 'scan');
  assert.equal(transient.rows.length, 5);

  // 5) API surface (CloudflareEdgeCatalogService.read) surfaces non-retryable deep_offset_unsupported.
  t.mock.restoreAll();
  const apiOpened = serve(t);
  const { read } = await mount([budgetIndex], {
    names: ['hot-budget0', 'hot-budget1'],
    counts: [4_000, 4_000],
    disclosed: ['key', 'n'],
    cols: ['key', 'n'],
  });
  const apiRes = await read({ filters: [eq('key', 'hot')], offset: 7_500, limit: 20 });
  assert.equal(apiRes.status, 'unknown');
  assert.equal(apiRes.outcome, 'incomplete');
  assert.equal(apiRes.error?.code, 'deep_offset_unsupported');
  assert.equal(apiRes.error?.retryable, false);
  assert.equal(
    apiOpened.some((n) => n !== 'hot-budget-index'),
    false,
  );
});

test('pureBoundary caps exact RG-boundary offsets and limit=0 on both lateMaterialize and direct paths', async (t) => {
  serve(t);
  const indexShard = shardOf('hot-pure-index', 12_000);

  // Exact RG-boundary offset=1,000 after skipping pure RG 1 ('hot' rows 1,000..1,999) lands at row 0 of RG 2.
  const exactBoundary = await queryRemoteParquetShards({
    shards: [indexShard],
    columns: ['__row_pos'],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 1_000,
    limit: 10,
    deadline: Date.now() + 10_000,
  });
  assert.deepEqual(
    exactBoundary.rows.map((r: any) => Number(r.__row_pos.$number)),
    Array.from({ length: 10 }, (_, i) => 2_000 + i),
  );
  assert.equal(exactBoundary.telemetry.rowGroupsScanned, 1);
  // RG 2 has 5 pages of 200 rows per column; capping to [0, 11) scans only page 0 of 'key' + page 0 of '__row_pos'.
  assert.equal(exactBoundary.telemetry.pagesScanned, 2);
  assert.equal(exactBoundary.hasMore, true);

  // Exact offset=0 on first surviving pure RG (RG 1) also caps to [0, 11) instead of scanning all 5 pages.
  const zeroStart = await queryRemoteParquetShards({
    shards: [indexShard],
    columns: ['__row_pos'],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 0,
    limit: 10,
    deadline: Date.now() + 10_000,
  });
  assert.deepEqual(
    zeroStart.rows.map((r: any) => Number(r.__row_pos.$number)),
    Array.from({ length: 10 }, (_, i) => 1_000 + i),
  );
  assert.equal(zeroStart.telemetry.rowGroupsScanned, 1);
  assert.equal(zeroStart.telemetry.pagesScanned, 2);

  // Non-lateMaterialize path at exact RG boundary (offset=1,000) and limit=0.
  const directBoundary = await queryRemoteParquetShards({
    shards: [indexShard],
    columns: ['key'],
    filters: [{ column: 'key', op: 'eq', value: 'hot' }],
    offset: 1_000,
    limit: 10,
    deadline: Date.now() + 10_000,
  });
  assert.equal(directBoundary.rows.length, 10);
  assert.equal(directBoundary.telemetry.rowGroupsScanned, 1);
  assert.equal(directBoundary.telemetry.pagesScanned, 1);
  assert.equal(directBoundary.telemetry.rowGroupsPruned, 2); // RG 0 ('aaa') + RG 1 ('hot').

  for (const columns of [['__row_pos'], ['key']] as const) {
    const zeroLimit = await queryRemoteParquetShards({
      shards: [indexShard],
      columns: [...columns],
      filters: [{ column: 'key', op: 'eq', value: 'hot' }],
      offset: 1_000,
      limit: 0,
      deadline: Date.now() + 10_000,
    });
    assert.deepEqual([zeroLimit.rows, zeroLimit.hasMore, zeroLimit.nextOffset], [[], true, 1_000]);
    assert.equal(zeroLimit.telemetry.rowGroupsScanned, 1);
    assert.equal(zeroLimit.telemetry.pagesScanned, 1);
  }
});

test('skipPureMatchPages handles multi-column misaligned page boundaries accurately', async (t) => {
  serve(t);
  const bytes = files.get('hot-misaligned0')!;
  const meta = parquetMetadata(new Uint8Array(bytes).buffer);
  const startsOf = (colIdx: number) => {
    const col = meta.row_groups[0]!.columns[colIdx]!;
    return readOffsetIndex(
      reader(
        bytes.subarray(
          Number(col.offset_index_offset),
          Number(col.offset_index_offset) + col.offset_index_length!,
        ),
      ),
    ).page_locations.map((p) => Number(p.first_row_index));
  };
  const aStarts = startsOf(0);
  const bStarts = startsOf(1);
  assert.notDeepEqual(
    aStarts,
    bStarts,
    'fixture must have misaligned page boundaries between a and b',
  );

  const bPure = 'y' + 'b'.repeat(120);
  const expected = Array.from({ length: 4_000 }, (_, i) => {
    const a = i < 2_500 ? 'x' : i < 3_000 ? ((i - 2_500) % 2 === 0 ? 'x' : 'z') : 'z';
    const b = i < 2_200 ? bPure : i < 2_400 ? ((i - 2_200) % 2 === 0 ? bPure : 'w') : 'w';
    return { a, b, n: i };
  }).filter((r) => r.a === 'x' && r.b === bPure);

  // Offset inside the intersected pure prefix of both columns (rows 0..~2,100).
  const inside = await queryRemoteParquetShards({
    shards: [shardOf('hot-misaligned0', 4_000)],
    columns: ['n'],
    filters: [
      { column: 'a', op: 'eq', value: 'x' },
      { column: 'b', op: 'eq', value: bPure },
    ],
    offset: 1_900,
    limit: 10,
    deadline: Date.now() + 10_000,
  });
  assert.deepEqual(
    inside.rows.map((r: any) => Number(r.n.$number)),
    expected.slice(1_900, 1_910).map((r) => r.n),
  );
  assert.ok(
    inside.telemetry.pagesPruned > 0,
    `expected pruned pages, got ${inside.telemetry.pagesPruned}`,
  );

  // Offset past the point where column b turns mixed (while column a is still pure 'x'):
  // intersection must stop before b's mixed page so row counts stay exact.
  const pastBMixed = await queryRemoteParquetShards({
    shards: [shardOf('hot-misaligned0', 4_000)],
    columns: ['n'],
    filters: [
      { column: 'a', op: 'eq', value: 'x' },
      { column: 'b', op: 'eq', value: bPure },
    ],
    offset: 2_250,
    limit: 10,
    deadline: Date.now() + 10_000,
  });
  assert.deepEqual(
    pastBMixed.rows.map((r: any) => Number(r.n.$number)),
    expected.slice(2_250, 2_260).map((r) => r.n),
  );
});
