/** Upload one catalog to local R2, or to the live bucket with --remote. Publish current.json last. */
import { execFile } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { basename, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const safeName = (name) =>
  typeof name === 'string' && /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const current = 'current.json';
const maxBytes = 300_000_000;

/** An exact-key table can point at its first shard twice. Upload each directory once. */
export function manifestIndexDirs(manifest) {
  const schema = manifest?.schema_version;
  const dirs = new Set();
  function add(entry) {
    const index = entry?.index;
    if (schema === 'ddk-search-graph-v2') {
      if (typeof index !== 'string' || !/^[a-f0-9]{64}$/.test(index))
        throw new Error('Expected a 64-char lowercase hex digest for each v2 index.');
    } else if (!safeName(index)) {
      throw new Error('Unsafe legacy index directory name.');
    }
    dirs.add(index);
  }

  if (schema === 'ddk-search-graph-v2') {
    if (!isObject(manifest.planes)) throw new Error('Missing v2 index planes.');
    const { search = [], exactKeys = [], graph } = manifest.planes;
    if (!Array.isArray(search) || !Array.isArray(exactKeys))
      throw new Error('Expected arrays for search and exactKeys.');
    const isHexDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    const assertSafeExternalKey = (value, label) => {
      if (!value.trim() || value.includes('..') || value.includes('\\') || value.includes('\0'))
        throw new Error(`Unsafe ${label} path.`);
    };
    for (const table of search) {
      add(table);
      // Include relative 64-hex passage dirs; validate external R2 key/prefix configs fail-closed.
      const passages = table?.passages;
      if (passages !== undefined && passages !== null) {
        if (typeof passages === 'string') {
          assertSafeExternalKey(passages, 'passages');
          if (isHexDigest(passages)) add({ index: passages });
        } else if (isObject(passages)) {
          if (passages.index !== undefined) add(passages);
          if (typeof passages.manifestKey === 'string')
            assertSafeExternalKey(passages.manifestKey, 'passages.manifestKey');
          else if (passages.manifestKey !== undefined)
            throw new Error('Expected a string passages.manifestKey.');
          if (typeof passages.prefix === 'string')
            assertSafeExternalKey(passages.prefix, 'passages.prefix');
          else if (passages.prefix !== undefined)
            throw new Error('Expected a string passages.prefix.');
        } else {
          throw new Error('Expected a string or object for search table passages.');
        }
      }
      if (table?.shards !== undefined) {
        if (!Array.isArray(table.shards)) throw new Error('Expected an array of search shards.');
        table.shards.forEach(add);
      }
    }
    for (const table of exactKeys) {
      const shards = table?.shards ?? [];
      if (!Array.isArray(shards)) throw new Error('Expected an array of exact-key shards.');
      shards.forEach(add);
      if (!shards.length || table.index !== undefined) add(table);
    }
    if (graph != null) add(graph);
  } else if (
    schema === 'ddk-row-search-v1' ||
    (schema === undefined && Array.isArray(manifest?.tables))
  ) {
    if (!Array.isArray(manifest.tables)) throw new Error('Missing v1 tables.');
    manifest.tables.forEach(add);
  } else {
    throw new Error(`Unsupported index manifest schema_version: ${String(schema)}`);
  }
  if (!dirs.size) throw new Error('The manifest references no indexes.');
  return [...dirs];
}

/** Check every referenced file before the first write. Ignore older builds beside these indexes. */
function prepareUpload(folder) {
  const files = [];
  function inspect(file) {
    const stat = lstatSync(join(folder, file));
    if (stat.isSymbolicLink()) throw new Error(`Refusing to upload symlink: ${file}`);
    if (stat.isFile() && stat.size >= maxBytes)
      throw new Error(`Rebuild with smaller shards. Each object must be under 300 MB: ${file}`);
    return stat;
  }
  function walk(dir) {
    const names = readdirSync(join(folder, dir)).sort();
    if (!names.length) throw new Error(`Refusing to upload an empty index directory: ${dir}`);
    for (const name of names) {
      const file = `${dir}/${name}`;
      const stat = inspect(file);
      if (stat.isDirectory()) walk(file);
      else if (stat.isFile()) files.push(file);
      else throw new Error(`Expected a regular file: ${file}`);
    }
  }
  if (!inspect(current).isFile()) throw new Error('Expected a regular current.json file.');
  const manifest = readFileSync(join(folder, current));
  for (const dir of manifestIndexDirs(JSON.parse(manifest.toString('utf8')))) {
    if (!inspect(dir).isDirectory()) throw new Error(`Expected an index directory: ${dir}`);
    walk(dir);
  }
  return { files, manifest };
}

export function collectUploadFiles(folder) {
  return [...prepareUpload(folder).files, current];
}

/** Publish only the manifest we inspected, after all its objects have succeeded. */
export async function uploadCatalog(folder, put) {
  const { files, manifest } = prepareUpload(folder);
  for (let i = 0; i < files.length; i += 3) {
    await Promise.all(files.slice(i, i + 3).map((file) => put(file, join(folder, file))));
  }
  if (!manifest.equals(readFileSync(join(folder, current))))
    throw new Error('The index changed during upload. Run the upload again.');
  const temp = mkdtempSync(join(tmpdir(), 'ddk-upload-'));
  try {
    const snapshot = join(temp, current);
    writeFileSync(snapshot, manifest);
    await put(current, snapshot);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function uploadMetadataForFile(file) {
  return {
    contentType: file.endsWith('.json') ? 'application/json' : 'application/octet-stream',
    cacheControl: file === current ? 'no-store' : 'public, max-age=31536000, immutable',
  };
}

async function runWrangler(args) {
  await run('npx', args, { cwd: import.meta.dirname, timeout: 10 * 60_000 });
}

const TRANSIENT_WRANGLER_RE =
  / - (?:429|50[0234]):|\[ERROR\] fetch failed|A fetch request failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)/i;

export function wranglerPut(bucket, catalog, remote, invoke = runWrangler) {
  if (!safeName(catalog)) throw new Error('Invalid catalog folder name.');
  return async (file, path) => {
    const { contentType, cacheControl } = uploadMetadataForFile(file);
    const key = `${bucket}/${catalog}/${file}`;
    const args = [
      '--no-install',
      'wrangler',
      'r2',
      'object',
      'put',
      key,
      '--file',
      path,
      '--content-type',
      contentType,
      '--cache-control',
      cacheControl,
      '--config',
      'wrangler.jsonc',
      remote ? '--remote' : '--local',
    ];
    // Repeating an immutable PUT is safe. Leave ambiguous pointer failures for readback.
    for (let attempt = 0; ; attempt++) {
      try {
        await invoke(args);
        break;
      } catch (error) {
        const detail = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
        if (!remote || file === current || attempt >= 5 || !TRANSIENT_WRANGLER_RE.test(detail))
          throw error;
        await wait(Math.min(8000, 1000 * 2 ** attempt));
      }
    }
    console.log(`Uploaded ${key}`);
  };
}

async function main([given, bucket, ...flags]) {
  if (!given || !bucket || flags.some((word) => word !== '--remote'))
    throw new Error('Usage: npm run upload -- <catalog index folder> <bucket> [--remote]');
  const folder = resolve(given);
  await uploadCatalog(folder, wranglerPut(bucket, basename(folder), flags.includes('--remote')));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2));
