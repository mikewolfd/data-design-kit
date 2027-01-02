/** This repository is public, so it holds no search engine. The operator's own copy stays out of Git. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectUploadFiles,
  manifestIndexDirs,
  uploadCatalog,
  uploadMetadataForFile,
  wranglerPut,
} from '../../search-server/upload.mjs';

const server = fileURLToPath(new URL('../../search-server/', import.meta.url));
const git = (...args: string[]) => execFileSync('git', args, { cwd: server, encoding: 'utf8' });

const digest = (ch: string) => ch.repeat(64);

test('Git holds no search engine, and ignores one that is put in place', () => {
  assert.equal(git('ls-files', '--', '.engine', 'engine.mjs', 'vendor', '*.wasm'), '');
  const places = ['.engine/any.mjs', 'engine.mjs', 'vendor/any.mjs'];
  assert.deepEqual(
    git('check-ignore', ...places)
      .trim()
      .split('\n'),
    places,
  );
});

test('v2 uploads nested search, exact-key shards and graph files once before current.json', () => {
  const root = mkdtempSync(join(tmpdir(), 'ddk-upload-v2-'));
  try {
    const searchDir = digest('a');
    const shard0 = digest('b');
    const shard1 = digest('c');
    const graphDir = digest('d');
    mkdirSync(join(root, searchDir, 'roaring'), { recursive: true });
    mkdirSync(join(root, shard0), { recursive: true });
    mkdirSync(join(root, shard1), { recursive: true });
    mkdirSync(join(root, graphDir, 'node_keys'), { recursive: true });
    writeFileSync(join(root, searchDir, 'manifest.json'), '{}');
    writeFileSync(join(root, searchDir, 'roaring', 'filters.bin'), 'x');
    writeFileSync(join(root, shard0, 'meta.json'), '{}');
    writeFileSync(join(root, shard1, 'keys.bin'), 'y');
    writeFileSync(join(root, graphDir, 'csr.bin'), 'z');
    writeFileSync(join(root, graphDir, 'node_keys', '00.bin'), 'w');
    writeFileSync(
      join(root, 'current.json'),
      JSON.stringify({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'urn:example:catalog',
        capabilities: ['sparse', 'exact_resolve', 'graph_neighbors'],
        planes: {
          search: [{ dataset: 'items', index: searchDir }],
          exactKeys: [
            {
              dataset: 'items',
              index: shard0,
              shards: [
                { shardId: 0, index: shard0 },
                { shardId: 1, index: shard1 },
              ],
            },
          ],
          graph: { index: graphDir },
        },
      }),
    );

    const files = collectUploadFiles(root);
    assert.deepEqual(files, [
      `${searchDir}/manifest.json`,
      `${searchDir}/roaring/filters.bin`,
      `${shard0}/meta.json`,
      `${shard1}/keys.bin`,
      `${graphDir}/csr.bin`,
      `${graphDir}/node_keys/00.bin`,
      'current.json',
    ]);
    assert.deepEqual(uploadMetadataForFile('current.json'), {
      contentType: 'application/json',
      cacheControl: 'no-store',
    });
    assert.deepEqual(uploadMetadataForFile(`${searchDir}/manifest.json`), {
      contentType: 'application/json',
      cacheControl: 'public, max-age=31536000, immutable',
    });
    assert.deepEqual(uploadMetadataForFile(`${graphDir}/csr.bin`), {
      contentType: 'application/octet-stream',
      cacheControl: 'public, max-age=31536000, immutable',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('v1 uploads shared table files once', () => {
  const root = mkdtempSync(join(tmpdir(), 'ddk-upload-v1-'));
  try {
    mkdirSync(join(root, 'tbl_0'), { recursive: true });
    writeFileSync(join(root, 'tbl_0', 'part.bin'), 'p');
    writeFileSync(
      join(root, 'current.json'),
      JSON.stringify({
        schema_version: 'ddk-row-search-v1',
        catalog: 'urn:example:catalog',
        tables: [
          { dataset: 'a', index: 'tbl_0' },
          { dataset: 'b', index: 'tbl_0' },
        ],
      }),
    );
    assert.deepEqual(collectUploadFiles(root), ['tbl_0/part.bin', 'current.json']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reject unsupported schemas, unsafe paths and symlinks', () => {
  assert.throws(
    () => manifestIndexDirs({ schema_version: 'ddk-row-search-v99', tables: [] }),
    /Unsupported index manifest schema_version/,
  );
  assert.throws(
    () =>
      manifestIndexDirs({
        schema_version: 'ddk-search-graph-v2',
        planes: { search: [{ index: 'not-a-hex-digest' }] },
      }),
    /64-char lowercase hex digest/,
  );
  assert.throws(
    () =>
      manifestIndexDirs({
        schema_version: 'ddk-row-search-v1',
        tables: [{ index: '../escape' }],
      }),
    /Unsafe legacy index directory name/,
  );

  const root = mkdtempSync(join(tmpdir(), 'ddk-upload-sym-'));
  try {
    const dir = digest('e');
    const outside = join(root, 'outside.bin');
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(outside, 'secret');
    symlinkSync(outside, join(root, dir, 'link.bin'));
    writeFileSync(
      join(root, 'current.json'),
      JSON.stringify({
        schema_version: 'ddk-search-graph-v2',
        planes: { search: [{ index: dir }] },
      }),
    );
    assert.throws(() => collectUploadFiles(root), /symlink/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a malformed plane cannot silently disappear from an upload', () => {
  const search = [{ index: digest('a') }];
  for (const planes of [
    {},
    { search, graph: {} },
    { search, exactKeys: {} },
    { search, exactKeys: [{ shards: [{}] }] },
    { search: [null], graph: { index: digest('b') } },
  ]) {
    assert.throws(() => manifestIndexDirs({ schema_version: 'ddk-search-graph-v2', planes }));
  }
});

test('preflight rejects a linked manifest, empty directories and objects at the 300 MB boundary', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ddk-upload-size-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, 'current.json');
  const table = join(root, 'table');
  const file = join(table, 'rows.bin');
  mkdirSync(table);
  writeFileSync(join(root, 'other.json'), JSON.stringify({ tables: [{ index: 'table' }] }));
  symlinkSync(join(root, 'other.json'), manifest);
  assert.throws(() => collectUploadFiles(root), /symlink/);
  rmSync(manifest);
  writeFileSync(manifest, JSON.stringify({ tables: [{ index: 'table' }] }));
  assert.throws(() => collectUploadFiles(root), /empty/);
  writeFileSync(file, '');
  truncateSync(file, 300_000_000);
  assert.throws(() => collectUploadFiles(root), /300 MB/);
  truncateSync(file, 299_999_999);
  assert.deepEqual(collectUploadFiles(root), ['table/rows.bin', 'current.json']);
});

test('a failed upload or changed manifest never switches readers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ddk-publish-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, 'current.json');
  mkdirSync(join(root, 'table'));
  writeFileSync(join(root, 'table', 'rows.bin'), 'rows');
  writeFileSync(manifest, JSON.stringify({ tables: [{ index: 'table' }] }));
  const attempts: string[] = [];
  await assert.rejects(
    uploadCatalog(root, async (file: string) => {
      attempts.push(file);
      throw new Error('write failed');
    }),
    /write failed/,
  );
  await assert.rejects(
    uploadCatalog(root, async (file: string) => {
      attempts.push(file);
      writeFileSync(manifest, '{}');
    }),
    /changed during upload/,
  );
  assert.deepEqual(attempts, ['table/rows.bin', 'table/rows.bin']);
});

test('retry a transient remote object failure, but send the pointer only once', async () => {
  const unavailable = Object.assign(new Error('offline'), {
    stderr: 'Failed to fetch path - 503: Service Unavailable',
  });
  const attempts: string[][] = [];
  const put = wranglerPut('bucket', 'sea', true, async (args: string[]) => {
    attempts.push(args);
    if (attempts.length !== 2) throw unavailable;
  });
  await put('table/data.bin', 'data.bin');
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.ok(attempts[0].includes('bucket/sea/table/data.bin'));
  assert.ok(attempts[0].includes('--remote'));
  await assert.rejects(put('current.json', 'pointer.json'), /offline/);
  assert.equal(attempts.length, 3);
});

test('retry transient wrangler fetch failed network blips on immutable objects, never on current.json', async () => {
  const blip = Object.assign(new Error('Command failed'), {
    stderr: '▲ [WARNING] A fetch request failed, likely due to a connectivity issue.\n✘ [ERROR] fetch failed',
  });
  let calls = 0;
  const put = wranglerPut('bucket', 'sea', true, async () => {
    calls += 1;
    if (calls === 1) throw blip;
  });
  await put('table/data.bin', 'data.bin');
  assert.equal(calls, 2);

  let pointerCalls = 0;
  const putPointer = wranglerPut('bucket', 'sea', true, async () => {
    pointerCalls += 1;
    throw blip;
  });
  await assert.rejects(putPointer('current.json', 'pointer.json'), /Command failed/);
  assert.equal(pointerCalls, 1);
});

test('v2 upload includes 64-hex passages and search shard dirs while failing closed on malformed entries', () => {
  const searchDir = digest('a');
  const passagesDir = digest('b');
  const passageObjDir = digest('c');
  const shardDir = digest('d');
  assert.deepEqual(
    manifestIndexDirs({
      schema_version: 'ddk-search-graph-v2',
      planes: {
        search: [
          { dataset: 'one', index: searchDir, passages: passagesDir },
          { dataset: 'two', index: searchDir, passages: { index: passageObjDir } },
          {
            dataset: 'three',
            index: searchDir,
            passages: 'external/passages/passage_manifest.json',
            shards: [{ index: shardDir }],
          },
          {
            dataset: 'four',
            index: searchDir,
            passages: { manifestKey: 'harbor/passages/manifest.json' },
          },
        ],
      },
    }),
    [searchDir, passagesDir, passageObjDir, shardDir],
  );
  for (const badTable of [
    { dataset: 'x', index: searchDir, shards: 'bad' },
    { dataset: 'x', index: searchDir, shards: [{ index: '../evil' }] },
    { dataset: 'x', index: searchDir, shards: [{ index: 'not-hex' }] },
    { dataset: 'x', index: searchDir, passages: 123 },
    { dataset: 'x', index: searchDir, passages: '   ' },
    { dataset: 'x', index: searchDir, passages: '../evil' },
    { dataset: 'x', index: searchDir, passages: { index: '../evil' } },
    { dataset: 'x', index: searchDir, passages: { manifestKey: '../evil' } },
  ]) {
    assert.throws(() =>
      manifestIndexDirs({ schema_version: 'ddk-search-graph-v2', planes: { search: [badTable] } }),
    );
  }
});
