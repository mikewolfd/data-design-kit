import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { matchesWhenDiscriminator } from '../../src/domain/row-actions';
import { handleMcpRequest } from '../../src/pages/api/mcp';
import { POST } from '../../src/pages/api/relationships';
import { CatalogAccess } from '../../src/server/access';
import { CatalogStore } from '../../src/server/catalog-store';
import { CloudflareEdgeCatalogService } from '../../src/server/cloudflare-platform';
import { setTestPlatformContainer } from '../../src/server/container';
import { createDocSpecCatalogOwner } from '../../src/server/docspec-owner';
import { clearParquetFooterCache } from '../../src/server/hyparquet-shards';
import { KEY_INDEX_EXT } from '../../src/server/key-index';
import { fail, fittingRows } from '../../src/server/shared';

// Text without an offset must not be read in the server's own zone.
process.env.TZ = 'America/New_York';

// Follow links between small Parquet tables through every reader. Each case states its joined pairs
// by hand, as [source row, target row]. They are never computed by a reader.
type Column = [type: string, ...values: unknown[]];
type Link = {
  source: Record<string, Column>;
  target: Record<string, Column>;
  keys: [source: string, target: string][];
  pairs: [number, number][];
  /** Also publish a key index for the target's keys. */
  index?: boolean;
  /** How the link treats null keys. The default is to skip them. */
  nulls?: 'match' | 'reject';
  /** A condition that both ends must meet. */
  when?: object;
  /** A shared rule for keys that the two ends write differently. */
  rule?: string;
  /** The source key sits in a list, which can only be followed from that end. This is the rest of its path. */
  inList?: object[];
};
// 2023-11-14T22:13:20Z, then the same instant with more digits.
const AT = '1700000000';
// Decimals that a float cannot hold, at four and at two places.
const CENTS = ['35327941.68', '-35327941.68', '0.07', '1.10', '99999999.99',
  ...Array.from({ length: 35 }, (_, i) => `${(i * 48_271_919) % 100_000_000}.${10 + ((i * 37) % 90)}`)];
const LINKS: Record<string, Link> = {
  'text never matches a number it looks like': {
    source: { id: ['string', 'x', '007', 'y'] },
    target: { ref: ['string', 'x', '7', 'x'] },
    keys: [['id', 'ref']],
    pairs: [[0, 0], [0, 2]],
    index: true,
  },
  'integers match across widths and past 2^53': {
    source: { id: ['int64', '9007199254740993', '9007199254740992', '5'], page: ['int32', '1', '1', '2'] },
    target: { id: ['int64', '9007199254740993', '5', '9007199254740993', '5'], page: ['int64', '1', '2', '2', '2'] },
    keys: [['id', 'id'], ['page', 'page']],
    pairs: [[0, 0], [2, 1], [2, 3]],
  },
  'true and false match themselves': {
    source: { on: ['bool_', true, false] },
    target: { on: ['bool_', true, true, false] },
    keys: [['on', 'on']],
    pairs: [[0, 0], [0, 1], [1, 2]],
  },
  'conditions apply to each end': {
    source: { id: ['string', 'a', 'a', 'b'], live: ['bool_', true, false, true], kind: ['string', 'org', 'org', 'org'] },
    target: { ref: ['string', 'a', 'a', 'b', 'a'], live: ['bool_', true, true, true, false], kind: ['string', 'org', 'person', 'person', 'org'] },
    keys: [['id', 'ref']],
    pairs: [[0, 0]],
    when: { all: [{ field: 'live', equals: true }, { field: 'kind', equals: 'org' }] },
    index: true,
  },
  'a ZIP Code matches by its first five digits, both ways': {
    source: { zip: ['string', '01069-1507', '010691507', '01069', '0106', 'M5V 2T6', null, '01070-0001', '99999-0001'] },
    target: { zip5: ['string', '01069', '01070', '01069', '01068', '0106', '99999', null] },
    keys: [['zip', 'zip5']],
    pairs: [[0, 0], [0, 2], [1, 0], [1, 2], [2, 0], [2, 2], [6, 1], [7, 5]],
    rule: 'urn:ddk:rule:zip-first-five',
    index: true,
  },
  'an EIN matches with or without its hyphen': {
    source: { ein: ['string', '12-3456789', '987654321', '1-23456789', null] },
    target: { ein: ['string', '123456789', '12-3456789', '98-7654321', '1-23456789'] },
    keys: [['ein', 'ein']],
    pairs: [[0, 0], [0, 1], [1, 2]],
    rule: 'urn:ddk:rule:ein-digits',
  },
  'each value of a list is looked up': {
    source: { ids: ['list_string', ['A', 'B', 'A'], ['C'], [], null, ['none'], [null]] },
    target: { id: ['string', 'A', 'B', 'C', 'A', null] },
    keys: [['ids', 'id']],
    pairs: [[0, 0], [0, 1], [0, 3], [1, 2]],
    inList: [{ each: true }],
  },
  'a field of each group in a list is looked up': {
    source: { groups: ['list_group', ['A', 'B'], ['C'], []] },
    target: { id: ['string', 'A', 'B', 'C', 'A', null] },
    keys: [['groups', 'id']],
    pairs: [[0, 0], [0, 1], [0, 3], [1, 2]],
    inList: [{ each: true }, { field: 'code' }],
  },
  'null keys match nothing by default': {
    source: { id: ['string', null, 'x'] },
    target: { ref: ['string', null, 'x', null] },
    keys: [['id', 'ref']],
    pairs: [[1, 1]],
    index: true,
  },
  'null keys match each other when the link says so': {
    source: { id: ['string', 'a', 'a', null], page: ['int64', null, '2', '2'] },
    target: { id: ['string', 'a', 'a', null], page: ['int64', null, '2', null] },
    keys: [['id', 'id'], ['page', 'page']],
    pairs: [[0, 0], [1, 1]],
    nulls: 'match',
  },
  'null keys are refused when the link says so': {
    source: { id: ['string', 'x', null] },
    target: { ref: ['string', 'x', 'x'] },
    keys: [['id', 'ref']],
    pairs: [[0, 0], [0, 1]],
    nulls: 'reject',
    index: true,
  },
  'dates match on both sides of 1970': {
    source: { day: ['date32', '2026-03-09', '1969-12-30', null] },
    target: { on: ['date32', '1969-12-30', '2026-03-09', '2026-03-10', '2026-03-09', null] },
    keys: [['day', 'on']],
    pairs: [[0, 1], [0, 3], [1, 0]],
    index: true,
  },
  'a key of text and a date needs both': {
    source: { number: ['string', '2026-04512', '2026-04512', 'E9-1', null], day: ['date32', '2026-03-09', '2026-03-10', '1969-12-30', '2026-03-09'] },
    target: { number: ['string', 'E9-1', '2026-04512', '2026-04512', '2026-04512', 'E9-1'], day: ['date32', '1969-12-31', '2026-03-09', '2026-03-09', null, '1969-12-30'] },
    keys: [['number', 'number'], ['day', 'day']],
    pairs: [[0, 1], [0, 2], [2, 4]],
    index: true,
  },
  'whole seconds match nanoseconds in another zone': {
    source: { at: ['timestamp[s]', AT, '-1', null] },
    target: { at: ['timestamp[ns, America/New_York]', `${AT}000000000`, `${AT}000000001`, '-1000000000', null] },
    keys: [['at', 'at']],
    pairs: [[0, 0], [1, 2]],
  },
  'a zoned millisecond matches a plain microsecond': {
    source: { at: ['timestamp[ms, America/New_York]', `${AT}123`, '-1'] },
    target: { at: ['timestamp[us]', `${AT}123000`, `${AT}123456`, '-1000', '-1'] },
    keys: [['at', 'at']],
    pairs: [[0, 0], [1, 2]],
  },
  'microseconds stay exact': {
    source: { at: ['timestamp[us, UTC]', `${AT}123456`, `${AT}123457`, '-1'] },
    target: { at: ['timestamp[us, America/New_York]', `${AT}123457`, '-1', `${AT}123000`] },
    keys: [['at', 'at']],
    pairs: [[1, 0], [2, 1]],
  },
  'a nanosecond matches no microsecond it falls between': {
    source: { at: ['timestamp[ns, UTC]', `${AT}123456000`, `${AT}123456789`, '-1', '-1000'] },
    target: { at: ['timestamp[us, UTC]', `${AT}123456`, `${AT}123457`, '-1', '0'] },
    keys: [['at', 'at']],
    pairs: [[0, 0], [3, 2]],
  },
  'a decimal matches only its exact value': {
    source: { amount: ['decimal128(10, 3)', '1.505', '2.000', '-1.505', '-1.510'] },
    target: { amount: ['decimal128(10, 2)', '1.50', '2.00', '-1.50', '-1.51', '1.51'] },
    keys: [['amount', 'amount']],
    pairs: [[1, 1], [3, 3]],
  },
  'a decimal always matches itself': {
    source: { amount: ['decimal128(14, 4)', ...CENTS.map((cents) => `${cents}00`)] },
    target: { amount: ['decimal128(10, 2)', ...CENTS] },
    keys: [['amount', 'amount']],
    pairs: CENTS.map((_, i) => [i, i] as [number, number]),
  },
  'bytes match themselves': {
    source: { raw: ['binary', 'a', 'é'] },
    target: { raw: ['binary', 'é', 'a', 'e', 'a'] },
    keys: [['raw', 'raw']],
    pairs: [[0, 1], [0, 3], [1, 0]],
  },
  'a date matches text that writes it the same way': {
    source: { day: ['date32', '2026-03-09', '1969-12-30'] },
    target: { on: ['string', '1969-12-30', '2026-03-09', '2026-03-10'] },
    keys: [['day', 'on']],
    pairs: [[0, 1], [1, 0]],
    index: true,
  },
  // Links with more matches than one page. The second source row has other matches of its own.
  'a hundred and twenty matches': {
    source: { id: ['string', 'k', 'other'] },
    target: { ref: ['string', ...Array.from({ length: 240 }, (_, i) => (i % 2 ? 'other' : 'k'))] },
    keys: [['id', 'ref']],
    pairs: Array.from({ length: 240 }, (_, i) => [i % 2, i] as [number, number]),
    index: true,
  },
  'twenty-six matches': {
    source: { id: ['string', 'k'] },
    target: { ref: ['string', ...Array<string>(26).fill('k')] },
    keys: [['id', 'ref']],
    pairs: Array.from({ length: 26 }, (_, i) => [0, i]),
    index: true,
  },
  // Two of these rows do not fit in one response.
  'three large matches': {
    source: { id: ['string', 'k'] },
    target: { ref: ['string', 'k', 'k', 'k'], body: ['string', 'a', 'b', 'c'].map((c, i) => (i ? c.repeat(300_000) : c)) as Column },
    keys: [['id', 'ref']],
    pairs: [[0, 0], [0, 1], [0, 2]],
    index: true,
  },
};

const GENERATOR = String.raw`
import datetime, decimal, hashlib, json, os, re, sys
import pyarrow as pa, pyarrow.parquet as pq
out, links = sys.argv[1], json.load(sys.stdin)
def column(kind, *values):
    if kind == 'list_string': return pa.array(values, pa.list_(pa.string()))
    if kind == 'list_group':
        return pa.array([[{'code': v, 'note': 'n'} for v in value] for value in values],
                        pa.list_(pa.struct([('code', pa.string()), ('note', pa.string())])))
    stamp = re.fullmatch(r'timestamp\[(\w+)(?:, (.+))?\]', kind)
    number = re.fullmatch(r'decimal128\((\d+), (\d+)\)', kind)
    dtype = (pa.timestamp(*stamp.groups()) if stamp else pa.decimal128(*map(int, number.groups())) if number
             else getattr(pa, kind)())
    read = (int if stamp or kind in ('int32', 'int64') else decimal.Decimal if number else bool if kind == 'bool_'
            else datetime.date.fromisoformat if kind == 'date32' else str.encode if kind == 'binary' else str)
    return pa.array([None if v is None else read(v) for v in values], dtype)
for n, link in enumerate(links):
    for side in ('source', 'target'):
        table = pa.table({name: column(*c) for name, c in link[side].items()})
        rows = table.num_rows
        table = table.append_column('row', pa.array(['%d' % i for i in range(rows)]))
        path = os.path.join(out, '%d-%s.parquet' % (n, side))
        pq.write_table(table, path)
        if side == 'source' or not link.get('index'): continue
        data = open(path, 'rb').read()
        keys = [k for _, k in link['keys']]
        order = pa.array(sorted(range(rows), key=lambda i: [(table[k][i].as_py() is None, str(table[k][i].as_py())) for k in keys] + [i]), pa.int64())
        facts = {'version': 1, 'columns': keys, 'rows': rows,
                 'members': [{'sha256': hashlib.sha256(data).hexdigest(), 'rows': rows, 'byteSize': len(data)}]}
        index = table.select(keys).take(order).append_column('__row_pos', order)
        pq.write_table(index.replace_schema_metadata({'ddk.key_index.v1': json.dumps(facts)}),
                       os.path.join(out, '%d-index.parquet' % n), write_page_index=True)
`;

const BASE = 'https://links.example.org/';
const FIXTURE = resolve('fixtures/watershed');
const RELATIONSHIP = 'urn:ddk-viewer:fixture:watershed:relationship:lookup';
const TWIN = `${RELATIONSHIP}:twin`;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const LOGICAL = { timestamp: 'timestamp', decimal: 'number', date: 'date', int: 'integer', bool: 'boolean' };
const LISTS: Record<string, object> = {
  list_string: { logicalType: 'array', items: { logicalType: 'string' } },
  list_group: { logicalType: 'array', items: { logicalType: 'object', properties: [{ name: 'code', logicalType: 'string' }] } },
};
const logicalType = (type: string) => Object.entries(LOGICAL).find(([prefix]) => type.startsWith(prefix))?.[1] ?? type;
let out: string;
const file = (name: string) => readFileSync(join(out, name));

before(() => {
  out = mkdtempSync(join(tmpdir(), 'ddk-record-follow-'));
  execFileSync(process.env.DDK_TEST_PYTHON ?? resolve('../.venv/bin/python'), ['-c', GENERATOR, out], {
    input: JSON.stringify(Object.values(LINKS)),
  });
});
after(() => {
  clearParquetFooterCache();
  rmSync(out, { recursive: true, force: true });
});

/** Serve the files over ranged GET, and record which are opened. */
function serve(t: TestContext) {
  clearParquetFooterCache();
  const opened = new Set<string>();
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const name = new URL(String(input)).pathname.slice(1);
    opened.add(name);
    const bytes = file(name);
    if (init.method === 'HEAD') return new Response(null, { headers: { etag: '"v1"', 'content-length': String(bytes.length) } });
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range')!)!.map(Number);
    return new Response(bytes.subarray(start, end! + 1) as unknown as BodyInit, {
      status: 206, headers: { etag: '"v1"', 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  });
  return opened;
}

const READERS = ['edge', 'edge with a key index', 'edge across two catalogs', 'node', 'node with local files'] as const;

/** Publish the two tables of one link in a catalog, and open it with one reader. */
async function mount(
  t: TestContext, n: number, { source, target, keys, nulls, when, index, rule, inList }: Link, reader: (typeof READERS)[number], title = 'Links',
) {
  const local = reader === 'node with local files';
  const apart = reader === 'edge across two catalogs';
  const catalog = JSON.parse(String(readFileSync(join(FIXTURE, 'catalog.ddk.json'))));
  const assembly = catalog.extensions['urn:ddk:catalog:assembly'];
  catalog.selections[0].release = catalog.releases[0].id;
  const ends = ([[source, 'source', 0], [target, 'target', 2]] as const).map(([columns, side, i]) => {
    const [version, rep] = [catalog.versions[i], catalog.representations[i]];
    const name = `${n}-${side}.parquet`;
    const bytes = file(name);
    const location = local ? pathToFileURL(join(out, name)).href : BASE + name;
    Object.assign(rep, {
      location, mediaType: 'application/vnd.apache.parquet', byteSize: bytes.length,
      rowCount: Object.values(columns)[0]!.length - 1,
    });
    Object.assign(version.reference, {
      scheme: 'urn:ddk:version:local-file-sha256', value: { location, sha256: sha256(bytes) },
    });
    const properties: any[] = [...Object.entries(columns).map(([name, [type]]) => (LISTS[type] ? { name, ...LISTS[type] } : { name, logicalType: logicalType(type) })),
      { name: 'row', logicalType: 'string' }];
    assembly.datasetDefinitions[version.dataset].properties = properties;
    assembly.disclosedDefinitionPaths[version.dataset] = [
      ...properties.map(({ name }) => [{ field: name }]),
      ...(i ? [] : keys.flatMap(([field]) => (inList ?? []).map((_, at) => [{ field }, ...inList!.slice(0, at + 1)]))),
    ];
    const datasetId = catalog.datasets.find((d: any) => d.alias === version.dataset).id;
    return { catalogId: apart && i ? 'far' : 'links', alias: version.dataset, binding: { datasetId, versionId: version.id, representationId: rep.id } };
  });
  catalog.identities[1].fields = keys.map(([, field]) => ({ path: [{ field }], virtual: false }));
  Object.assign(catalog.relationships[0], {
    ...(rule && { match: 'project_rule', rule: { id: rule, version: '1.0.0' } }),
    nulls: nulls ?? 'skip', scope: apart ? 'version_pair' : 'same_release',
    source: { dataset: ends[0]!.alias, paths: keys.map(([field]) => [{ field }, ...(inList ?? [])]), ...(when && { when }) },
    target: {
      dataset: ends[1]!.alias, paths: keys.map(([, field]) => [{ field }]), ...(when && { when }), ...(apart && { catalog: 'peer' }),
    },
  });
  // A second link reads the same rows of the same table by the same key.
  catalog.relationships[1] = { ...catalog.relationships[0], id: TWIN };
  if (reader === 'edge with a key index' || (apart && index)) {
    const idxBytes = file(`${n}-index.parquet`);
    const flen = idxBytes.readUInt32LE(idxBytes.length - 8);
    catalog.extensions[KEY_INDEX_EXT] = { schemaVersion: 1, indexes: [{
      dataset: ends[1]!.alias, columns: keys.map(([, field]) => field), url: `${BASE}${n}-index.parquet`,
      sha256: sha256(idxBytes),
      footerSha256: sha256(idxBytes.subarray(idxBytes.length - 8 - flen, idxBytes.length - 8)),
      byteSize: idxBytes.length, rows: Object.values(target)[0]!.length - 1,
    }] };
  }
  const stored: Record<string, Uint8Array> = {};
  const digests: Record<string, string> = {};
  const lock = JSON.parse(String(readFileSync(join(FIXTURE, 'catalog.lock.json'))));
  function publish(id: string, contents: object) {
    const files: Record<string, Uint8Array> = {
      'catalog.ddk.json': Buffer.from(JSON.stringify(contents)),
      'catalog.report.json': readFileSync(join(FIXTURE, 'catalog.report.json')),
    };
    for (const output of lock.extensions['urn:ddk:catalog:output-set'])
      if (files[output.path]) output.sha256 = sha256(files[output.path]!);
    files['catalog.lock.json'] = Buffer.from(JSON.stringify(lock));
    for (const [path, bytes] of Object.entries(files)) stored[`${id}/${path}`] = bytes;
    digests[id] = sha256(files['catalog.ddk.json']!);
    return { id, prefix: id, lockSha256: sha256(files['catalog.lock.json']!) };
  }
  const registrations = [];
  if (apart) {
    const far = publish('far', { ...catalog, id: 'urn:test:far', relationships: [] });
    registrations.push(far);
    catalog.imports = { peer: { id: 'urn:test:far', audience: 'public', lockSha256: far.lockSha256 } };
  }
  catalog.datasets[0].title = title;
  registrations.push(publish('links', catalog));
  const { lockSha256 } = registrations.at(-1)!;

  let service: CloudflareEdgeCatalogService;
  let store: any;
  if (reader.startsWith('edge')) {
    const getBytes = async (key: string) => stored[key] ?? fail('object_missing', key, 404);
    store = service = new CloudflareEdgeCatalogService({ head: async () => ({}), getBytes }, registrations);
  } else {
    const directory = join(out, `catalog-${n}-${local ? 'local' : 'remote'}`);
    mkdirSync(join(directory, 'recipes'), { recursive: true });
    for (const [path, bytes] of Object.entries(stored)) writeFileSync(join(directory, path.slice('links/'.length)), bytes);
    for (const { path } of lock.extensions['urn:ddk:catalog:output-set'])
      if (!stored[`links/${path}`]) writeFileSync(join(directory, path), readFileSync(join(FIXTURE, path)));
    const owner = await createDocSpecCatalogOwner({ directory, lockSha256, permittedRoots: [out] });
    t.after(() => owner.close());
    store = new CatalogStore([{ id: 'links', mode: 'application', directory, lockSha256 }], 'public');
    service = new CatalogAccess(store, new Map([['links', owner]])) as any;
  }
  const catalogSha256 = digests.links!;
  const scope = (end: 0 | 1) => {
    const { catalogId, binding } = ends[end]!;
    return { catalogId, catalogSha256: digests[catalogId]!, ...binding };
  };
  const read = (end: 0 | 1, request: object): Promise<any> => service.read({ ...scope(end), ...request });
  return {
    read, scope, service, catalogSha256, ends,
    /** Call an MCP tool as a client does. */
    async mcp(tool: string, args: object): Promise<any> {
      const params = { name: tool, arguments: { catalogId: 'links', ...args } };
      const { result, error } = await handleMcpRequest(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params }, { access: service, store } as any,
      );
      assert.equal(error, undefined);
      return (result as any).structuredContent;
    },
    /** Follow the link from a row of one end to the other. */
    follow: (from: 0 | 1, row: object, request: object = {}): Promise<any> => service.rowAction({
      catalogId: ends[from]!.catalogId, catalogSha256: digests[ends[from]!.catalogId], direction: from ? 'reverse' : 'forward',
      targetCatalogId: ends[1 - from]!.catalogId, targetCatalogSha256: digests[ends[1 - from]!.catalogId], row,
      action: { id: 'follow', label: 'Follow', kind: 'follow_relationship', relationshipId: RELATIONSHIP, context: ends[from]!.binding as any },
      ...request,
    } as any),
  };
}

const PAGES: Record<string, number[]> = {
  'a hundred and twenty matches': [25, 25, 25, 25, 20],
  'twenty-six matches': [25, 1],
  'three large matches': [1, 1, 1],
};

for (const [n, [name, link]] of Object.entries(LINKS).entries()) {
  test(`following a link: ${name}`, async (t) => {
    for (const reader of READERS) {
      if (reader === 'edge with a key index' && !link.index) continue;
      await t.test(reader, async (t) => {
        const opened = serve(t);
        const { follow, read } = await mount(t, n, link, reader);
        for (const from of [0, 1] as const) {
          const keys = link.keys.map((pair) => pair[from]!);
          const end = from ? link.target : link.source;
          const columns = [...new Set([...keys, ...(link.when ? ['live', 'kind'] : []), 'row'])];
          const { rows } = await read(from, { limit: 100, columns });
          if (from && link.inList) {
            assert.equal((await follow(from, rows[0])).refusalCode, 'ACTION-RELATIONSHIP-UNAVAILABLE');
            continue;
          }
          for (const row of rows) {
            const found = await follow(from, row);
            if (link.nulls === 'reject' && keys.some((key) => end[key]![Number(row.row) + 1] === null)) {
              assert.equal(found.refusalCode, 'ACTION-KEY-NULL');
              continue;
            }
            const expected = link.pairs.filter((pair) => String(pair[from]) === row.row).map((pair) => String(pair[1 - from]));
            assert.equal(found.status, ['missing', 'singular'][expected.length] ?? 'multiple', found.refusalReason);
            const pages = [found];
            while (pages.at(-1).cursor) {
              pages.push(await follow(from, row, { cursor: pages.at(-1).cursor }));
              // Every page is one of many, even a page of one record.
              assert.equal(pages.at(-1).status, 'multiple', pages.at(-1).refusalReason);
            }
            assert.deepEqual(pages.map((page) => !!page.continued), pages.map((_, i) => i > 0));
            assert.deepEqual(pages.flatMap((page) => page.records).map((r: any) => r.row), expected, String(row.row));
            if (PAGES[name] && !from && row.row === '0')
              assert.deepEqual(pages.map((page) => page.records.length), PAGES[name]);
          }
        }
        // A rule reads a range of keys, which the index of exact keys does not answer.
        const indexed = !link.rule && (reader === 'edge with a key index' || (reader === 'edge across two catalogs' && !!link.index));
        assert.equal(opened.has(`${n}-index.parquet`), indexed);
      });
    }
  });
}

const at = (digits: string) => `2023-11-14T22:13:20.${digits}`;
const eq = (value: unknown) => ({ op: 'eq', value });
/** Filters on the plain microsecond column: AT.123000, AT.123456, then 1 ms and 1 µs before 1970. */
const TIMESTAMP_FILTERS: [{ op: string; value: unknown }, string[]][] = [
  [eq(`${at('123456')}Z`), ['1']],
  [eq('2023-11-14T17:13:20.123456-05:00'), ['1']],
  [eq(at('123456').replace('T', ' ')), ['1']],
  [eq(at('123456').replace('.', ',')), ['1']],
  [eq(`${at('123456')} [America/New_York]`), ['1']],
  [eq({ $number: `${AT}123456` }), ['1']],
  [eq('Tue, 14 Nov 2023 22:13:20 GMT'), []],
  [eq(at('1234561')), []],
  [{ op: 'ne', value: at('1234561') }, ['0', '1', '2', '3']],
  [{ op: 'gt', value: at('1234559') }, ['1']],
  [{ op: 'gte', value: at('1234561') }, []],
  [{ op: 'lt', value: '1969-12-31T23:59:59.9999991Z' }, ['2', '3']],
  [{ op: 'lte', value: '1969-12-31T23:59:59.9999989Z' }, ['2']],
  [{ op: 'in', value: [at('1234561'), '1969-12-31T23:59:59.999999Z'] }, ['3']],
  [{ op: 'in', value: [at('1234561')] }, []],
];
const DATE_FILTERS: [{ op: string; value: unknown }, string[]][] = [
  [eq('2026-03-09'), ['1', '3']],
  [eq({ type: 'date', days: { $number: '-2' } }), ['0']],
  [{ op: 'gt', value: { type: 'date', days: { $number: '20521' } } }, ['2']],
  [{ op: 'in', value: [{ type: 'date', days: { $number: '-2' } }, '2026-03-10'] }, ['0', '2']],
  [eq(null), ['4']],
];

/** Filters on amounts of two places: 1.50, 2.00, -1.50, -1.51, 1.51. */
const DECIMAL_FILTERS: [{ op: string; value: unknown }, string[]][] = [
  [eq({ $number: '1.50' }), ['0']],
  [eq('1.5'), ['0']],
  [eq({ $number: '1.505' }), []],
  [{ op: 'ne', value: '1.505' }, ['0', '1', '2', '3', '4']],
  [{ op: 'gt', value: '1.505' }, ['1', '4']],
  [{ op: 'gte', value: '1.505' }, ['1', '4']],
  [{ op: 'lt', value: '-1.505' }, ['3']],
  [{ op: 'lte', value: '-1.505' }, ['3']],
  [{ op: 'gte', value: '-1.505' }, ['0', '1', '2', '4']],
  [{ op: 'in', value: ['1.505', '-1.51'] }, ['3']],
  [{ op: 'in', value: ['1.505'] }, []],
];

test('read filters take every form of a date, timestamp or decimal', async (t) => {
  const cases = [
    ['a zoned millisecond matches a plain microsecond', 'at', TIMESTAMP_FILTERS],
    ['dates match on both sides of 1970', 'on', DATE_FILTERS],
    ['a decimal matches only its exact value', 'amount', DECIMAL_FILTERS],
  ] as const;
  for (const reader of ['edge', 'node', 'node with local files'] as const) {
    await t.test(reader, async (t) => {
      serve(t);
      for (const [name, column, filters] of cases) {
        const { read } = await mount(t, Object.keys(LINKS).indexOf(name), LINKS[name]!, reader);
        for (const [filter, expected] of filters) {
          const page = await read(1, { filters: [{ column, ...filter }] });
          assert.deepEqual(page.rows.map((r: any) => r.row), expected, JSON.stringify(filter));
        }
        await assert.rejects(read(1, { filters: [{ column, ...eq('soon') }] }), { code: 'invalid_parameters' });
      }
    });
  }
});

test('part of a text is found by every reader, and only in text', async (t) => {
  const name = 'a key of text and a date needs both';
  for (const reader of ['edge', 'node', 'node with local files'] as const) {
    await t.test(reader, async (t) => {
      serve(t);
      const { read } = await mount(t, Object.keys(LINKS).indexOf(name), LINKS[name]!, reader);
      const inside = (column: string, value: string) => read(1, { filters: [{ column, op: 'contains', value }] });
      for (const [value, expected] of [['e9-', ['0', '4']], ['0451', ['1', '2', '3']], ['%', []], ['_', []], ["'", []]] as const)
        assert.deepEqual((await inside('number', value)).rows.map((r: any) => r.row), expected, value);
      await assert.rejects(inside('day', '2026'), { code: 'invalid_filter' });
      await assert.rejects(inside('number', ' '), { code: 'invalid_filter' });
    });
  }
});

test('an MCP client can look up and follow a row with the values it was given', async (t) => {
  serve(t);
  for (const [name, row, matches] of [
    ['a key of text and a date needs both', 4, ['2']],
    ['microseconds stay exact', 1, ['2']],
  ] as const) {
    const { mcp } = await mount(t, Object.keys(LINKS).indexOf(name), LINKS[name]!, 'edge');
    const key = (await mcp('catalog_read', { dataset: 'stations', limit: 10 })).rows[row];
    const found = await mcp('catalog_row_action', { dataset: 'stations', action: 'inspect_row', row: key });
    assert.deepEqual([found.status, found.records?.[0]], ['singular', key], found.refusalReason);
    const followed = await mcp('catalog_row_action', {
      dataset: 'stations', action: 'follow_relationship', relationshipId: RELATIONSHIP, direction: 'reverse', row: key,
    });
    assert.deepEqual(followed.records?.map((r: any) => r.row), matches, followed.refusalReason);
  }
});

test('a link condition compares a date or timestamp by value', () => {
  const row = {
    day: { type: 'date', days: { $number: '-2' } },
    at: { type: 'timestamp', unit: 'us', value: { $number: `${AT}123000` } },
  };
  const matches = (field: string, equals: string) => matchesWhenDiscriminator(row, { field, equals });
  assert.deepEqual([matches('day', '1969-12-30'), matches('day', '1969-12-31')], [true, false]);
  assert.deepEqual([matches('at', `${at('123')}Z`), matches('at', `${at('1230001')}Z`)], [true, false]);
});

const MANY = 'a hundred and twenty matches';
const many = (t: TestContext, reader: (typeof READERS)[number], title?: string) =>
  mount(t, Object.keys(LINKS).indexOf(MANY), LINKS[MANY]!, reader, title);

test('a cursor continues only the link, direction, key and catalog version it came from', async (t) => {
  for (const reader of READERS) {
    await t.test(reader, async (t) => {
      serve(t);
      const { follow, read, scope, service, catalogSha256 } = await many(t, reader);
      const row = { id: 'k', ref: 'k' };
      const { cursor } = await follow(0, row);
      const other = (relationshipId: string) => ({
        cursor, action: { id: 'f', label: 'f', kind: 'follow_relationship', relationshipId, context: ends[0].binding },
      });
      const { ends } = await many(t, reader);
      const refused = { code: 'cursor_mismatch', status: 409 };
      assert.equal((await follow(0, row, other(RELATIONSHIP))).status, 'multiple');
      await assert.rejects(follow(0, row, other(TWIN)), refused);
      await assert.rejects(follow(1, row, { cursor }), refused);
      await assert.rejects(follow(0, { id: 'other' }, { cursor }), refused);
      await assert.rejects(read(1, { filters: [{ column: 'ref', ...eq('k') }], cursor }), refused);
      await assert.rejects(follow(0, row, { cursor: 'forged' }), { code: 'invalid_cursor', status: 400 });

      // Each part of the link counts by itself.
      const link = ['source digest', 'relationship', 'forward'];
      const page = { ...scope(1), filters: [{ column: 'ref', ...eq('k') }], limit: 25 };
      const { nextCursor } = (await service.read(page, { link })) as any;
      assert.ok(((await service.read({ ...page, cursor: nextCursor }, { link })) as any).rows.length);
      for (const i of [0, 1, 2])
        await assert.rejects(service.read({ ...page, cursor: nextCursor }, { link: link.with(i, 'other') }), refused);

      // A new release of the catalog. Its readers share one signing key only on the edge.
      const next = await many(t, reader, 'Republished');
      assert.notEqual(next.catalogSha256, catalogSha256);
      // Between two catalogs only the source is republished, so every other part of the scope is the same.
      if (reader === 'edge across two catalogs') assert.deepEqual(next.ends, ends);
      await assert.rejects(next.follow(0, row, { cursor }), (error: any) =>
        ['cursor_mismatch', 'invalid_cursor'].includes(error.code));
      await assert.rejects(next.follow(0, row, { cursor, catalogSha256 }), { code: 'catalog_mismatch' });
    });
  }
});

test('the relationships endpoint and MCP reach every match', async (t) => {
  serve(t);
  const { mcp, service, catalogSha256, ends } = await many(t, 'edge');
  setTestPlatformContainer({ catalogService: service } as any);
  t.after(() => setTestPlatformContainer(undefined));
  const post = async (cursor?: string): Promise<any> => {
    const body = JSON.stringify({
      catalogId: 'links', catalogSha256, binding: ends[0]!.binding, relationshipId: RELATIONSHIP, direction: 'forward',
      targetCatalogId: 'links', targetCatalogSha256: catalogSha256, row: { id: 'k' }, cursor,
    });
    const request = new Request('https://viewer.example.org/api/relationships', {
      method: 'POST', body, headers: { 'content-type': 'application/json' },
    });
    const response = await POST({ request, locals: {}, url: new URL(request.url) } as any);
    return { http: response.status, ...(await response.json()) };
  };
  const tool = (cursor?: string) => mcp('catalog_row_action', {
    dataset: 'observations', action: 'follow_relationship', relationshipId: RELATIONSHIP, direction: 'forward',
    targetCatalogId: 'links', row: { id: 'k' }, ...(cursor && { cursor }),
  });
  const expected = Array.from({ length: 120 }, (_, i) => String(2 * i));
  for (const call of [post, tool]) {
    const pages = [await call()];
    while (pages.at(-1).cursor) pages.push(await call(pages.at(-1).cursor));
    assert.deepEqual(pages.flatMap((page) => page.records.map((r: any) => r.row)), expected);
    // A client can tell a server that read its cursor from one that sent the first page again.
    assert.deepEqual(pages.map((page) => page.continued), [undefined, true, true, true, true]);
    // Nothing on an unfinished page looks like a total.
    assert.ok(pages.every((page) => !('total' in page) && !('indexPage' in page)));
  }
  const bad = await post('forged');
  assert.deepEqual([bad.http, bad.code ?? bad.error?.code], [400, 'invalid_cursor']);
});

test('an assistant is told how a link matches, and that an empty answer proves nothing', async (t) => {
  serve(t);
  const cases: [string, object, RegExp][] = [
    ['each value of a list is looked up', { ids: ['none'] }, /each value in the list/],
    ['a ZIP Code matches by its first five digits, both ways', { zip: '88888-0001' }, /first five digits of the ZIP Code/],
  ];
  for (const [name, row, matching] of cases) {
    const n = Object.keys(LINKS).indexOf(name);
    const { mcp, ends } = await mount(t, n, LINKS[name]!, 'edge');
    const { recordLinks } = await mcp('catalog_browse', { dataset: ends[0]!.alias });
    const link = recordLinks.links.find((link: any) => link.relationshipId === RELATIONSHIP);
    assert.match(link.matching, matching);
    const found = await mcp('catalog_row_action', {
      dataset: ends[0]!.alias, action: 'follow_relationship', relationshipId: RELATIONSHIP, direction: 'forward',
      targetCatalogId: 'links', row,
    });
    assert.equal(found.status, 'missing');
    assert.match(found.note, /not proof that it has nothing/);
  }
});

test('a list too long for one lookup is refused, not cut', async (t) => {
  serve(t);
  const name = 'each value of a list is looked up';
  const { follow } = await mount(t, Object.keys(LINKS).indexOf(name), LINKS[name]!, 'edge');
  const found = await follow(0, { ids: Array.from({ length: 257 }, (_, i) => `v${i}`) });
  assert.equal(found.refusalCode, 'ACTION-KEY-LIST-TOO-LONG');
});

test('a page keeps at least one row, however large', () => {
  const [large, small] = ['x'.repeat(600_000), 'y'];
  assert.deepEqual(fittingRows([large, small]), [large]);
  assert.deepEqual(fittingRows([small, large, small]), [small]);
  assert.deepEqual(fittingRows([small, small]), [small, small]);
  assert.deepEqual(fittingRows([]), []);
});
