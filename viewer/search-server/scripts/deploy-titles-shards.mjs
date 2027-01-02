#!/usr/bin/env node
/**
 * Zero-dependency CLI staging & deploying `ddk-titles-shard-0..N-1` from
 * `wrangler.titles-shard.template.jsonc` + `shards_manifest.json`.
 * Supports `--shards 0,1` canary subsets, `--dry-run` compressed bundle gate
 * (`<= 10 MiB`), `--deploy` with bounded concurrency (`<= 4`), optional `/health`
 * checks, and optional `--warm` invoking `warm-us-pops.mjs`.
 *
 * Dependency tier: Node built-ins only (zero npm dependencies, zero secrets).
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

const execFileAsync = promisify(execFile);

export const MAX_CONCURRENCY = 4;
export const DEFAULT_CONCURRENCY = 2;
export const DEFAULT_MAX_GZIP_BYTES = 10 * 1024 * 1024;
export const DEFAULT_USER_AGENT =
  'ddk-deploy-titles-shards/1.0 (+https://developers.cloudflare.com/workers/)';
const HEX64_RE = /^[a-f0-9]{64}$/;
const SAFE_FILE_RE = /^[A-Za-z0-9._-]+$/;
const PLACEHOLDER_RE = /__[A-Z0-9_]+__/;
const CODEC_ENV_NAMES = new Map([
  ['osq_2b_fastscan', 'osq_2b'],
  ['everett_pca_4221', 'everett_4221'],
  ['everett_pca_4321', 'everett_4321'],
  ['everett_pca', 'everett_pca'],
]);

function requireValue(argv, idx, flag) {
  if (idx >= argv.length || argv[idx] === undefined) {
    throw new Error(`Missing value for ${flag}`);
  }
  return argv[idx];
}

function parsePositiveInt(raw, flag) {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be a positive integer, got ${raw}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${flag} must be a positive safe integer, got ${raw}`);
  }
  return value;
}

export function parseArgs(argv) {
  const defaultTemplate = resolve(
    import.meta.dirname,
    '..',
    'wrangler.titles-shard.template.jsonc',
  );
  const opts = {
    template: defaultTemplate,
    manifest: null,
    shardDir: null,
    wasmDir: null,
    wrangler: 'wrangler',
    shards: null,
    concurrency: DEFAULT_CONCURRENCY,
    maxGzipBytes: DEFAULT_MAX_GZIP_BYTES,
    dryRun: false,
    deploy: false,
    healthUrlTemplate: null,
    warm: false,
    warmEndpoint: null,
    warmQueries: null,
    userAgent: DEFAULT_USER_AGENT,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--deploy') opts.deploy = true;
    else if (arg === '--warm') opts.warm = true;
    else if (arg === '--template') opts.template = resolve(requireValue(argv, ++i, arg));
    else if (arg === '--manifest') opts.manifest = resolve(requireValue(argv, ++i, arg));
    else if (arg === '--shard-dir') opts.shardDir = resolve(requireValue(argv, ++i, arg));
    else if (arg === '--wasm-dir') opts.wasmDir = resolve(requireValue(argv, ++i, arg));
    else if (arg === '--wrangler') opts.wrangler = requireValue(argv, ++i, arg);
    else if (arg === '--health-url-template') opts.healthUrlTemplate = requireValue(argv, ++i, arg);
    else if (arg === '--warm-endpoint') opts.warmEndpoint = requireValue(argv, ++i, arg);
    else if (arg === '--warm-queries') opts.warmQueries = resolve(requireValue(argv, ++i, arg));
    else if (arg === '--user-agent') opts.userAgent = requireValue(argv, ++i, arg).trim();
    else if (arg === '--concurrency') {
      const c = parsePositiveInt(requireValue(argv, ++i, arg), '--concurrency');
      if (c > MAX_CONCURRENCY) {
        throw new Error(`--concurrency must be in [1, ${MAX_CONCURRENCY}], got ${c}`);
      }
      opts.concurrency = c;
    } else if (arg === '--max-gzip-bytes') {
      opts.maxGzipBytes = parsePositiveInt(requireValue(argv, ++i, arg), '--max-gzip-bytes');
    } else if (arg === '--shards') {
      const raw = requireValue(argv, ++i, arg);
      const parsed = raw.split(',').map((part) => {
        const trimmed = part.trim();
        if (!/^\d+$/.test(trimmed)) throw new Error(`Invalid shard index in --shards: ${trimmed}`);
        return Number(trimmed);
      });
      if (parsed.length === 0) throw new Error('--shards must list at least one index');
      opts.shards = [...new Set(parsed)].sort((a, b) => a - b);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.userAgent) throw new Error('--user-agent must be non-empty');
  return opts;
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function assertRegularFile(filePath, label) {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} must be a regular file (no symlinks): ${filePath}`);
  }
  return st;
}

export function loadAndValidateManifest(manifestPath, shardDir) {
  assertRegularFile(manifestPath, 'manifest');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.schema !== 'fast-search/titles-shards-manifest' || manifest.version !== 1) {
    throw new Error('Invalid shards_manifest.json schema or version.');
  }
  if (manifest.audienceScope !== 'public') {
    throw new Error('Refusing non-public shards_manifest.json.');
  }
  if (!HEX64_RE.test(String(manifest.releaseDigest ?? ''))) {
    throw new Error('Invalid releaseDigest in shards_manifest.json.');
  }
  const codecTag = CODEC_ENV_NAMES.get(String(manifest.codec));
  if (!codecTag) {
    throw new Error(`Unsupported codec in shards_manifest.json: ${String(manifest.codec)}`);
  }
  if (!Array.isArray(manifest.shards) || manifest.shards.length === 0) {
    throw new Error('shards_manifest.json contains no shards.');
  }
  const byId = new Map();
  for (const entry of manifest.shards) {
    const file = String(entry.file ?? '');
    if (!SAFE_FILE_RE.test(file) || file === '.' || file === '..') {
      throw new Error(`Unsafe shard filename: ${file}`);
    }
    if (!HEX64_RE.test(String(entry.sha256 ?? ''))) {
      throw new Error(`Invalid sha256 for shard ${String(entry.shardId)}`);
    }
    const fullPath = join(shardDir, file);
    assertRegularFile(fullPath, `shard ${file}`);
    const actualSha = sha256File(fullPath);
    if (actualSha !== entry.sha256) {
      throw new Error(`SHA-256 mismatch for ${file}: expected ${entry.sha256}, got ${actualSha}`);
    }
    const shardId = Number(entry.shardId);
    if (!Number.isSafeInteger(shardId) || shardId < 0 || byId.has(shardId)) {
      throw new Error(
        `Invalid or duplicate shardId in shards_manifest.json: ${String(entry.shardId)}`,
      );
    }
    byId.set(shardId, { ...entry, fullPath });
  }
  return { manifest, codecTag, byId };
}

export function renderShardConfig(templateText, replacements) {
  let rendered = templateText;
  for (const [token, value] of Object.entries(replacements)) {
    rendered = rendered.replaceAll(token, String(value));
  }
  const leftover = PLACEHOLDER_RE.exec(rendered);
  if (leftover) {
    throw new Error(`Unsubstituted template placeholder remains: ${leftover[0]}`);
  }
  return rendered;
}

function measureDirGzipBytes(dir) {
  let totalGzip = 0;
  let totalRaw = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = measureDirGzipBytes(full);
      totalGzip += sub.totalGzip;
      totalRaw += sub.totalRaw;
    } else if (entry.isFile() && !entry.name.endsWith('.map')) {
      const data = readFileSync(full);
      totalRaw += data.byteLength;
      totalGzip += gzipSync(data, { level: 9 }).byteLength;
    }
  }
  return { totalRaw, totalGzip };
}

function stageShardBundle({
  stageDir,
  shardEntry,
  numShards,
  wasmDir,
  templateText,
  codecTag,
  releaseTag,
  searchServerDir,
}) {
  const shardDst = join(stageDir, 'shard.bin');
  copyFileSync(shardEntry.fullPath, shardDst);

  const wasmFile = join(wasmDir, 'vpack_wasm_bg.wasm');
  const wasmJs = join(wasmDir, 'vpack_wasm.js');
  assertRegularFile(wasmFile, 'vpack_wasm_bg.wasm');
  assertRegularFile(wasmJs, 'vpack_wasm.js');
  copyFileSync(wasmFile, join(stageDir, 'vpack_wasm_bg.wasm'));
  copyFileSync(wasmJs, join(stageDir, 'vpack_wasm.js'));

  const servePath = join(searchServerDir, 'titles-shard-serve.ts').replaceAll('\\', '/');
  const entrySource = [
    "import { WorkerEntrypoint } from 'cloudflare:workers';",
    "import shardBytes from './shard.bin';",
    "import wasmModule from './vpack_wasm_bg.wasm';",
    "import { initSync, Osq2bFastScanScorer, scoreEverettPcaRows } from './vpack_wasm.js';",
    `import { createCachedR2MetaHandler } from ${JSON.stringify(join(searchServerDir, 'serve.ts').replaceAll('\\', '/'))};`,
    `import { createTitlesShardWorker, createWasmTitlesShardScorer } from ${JSON.stringify(servePath)};`,
    '',
    'initSync({ module: wasmModule });',
    'const cachedR2MetaFetch = createCachedR2MetaHandler();',
    'export class CachedR2Meta extends WorkerEntrypoint {',
    '  fetch(request: Request): Promise<Response> {',
    '    return cachedR2MetaFetch(request, this.env as never);',
    '  }',
    '}',
    'const scorer = createWasmTitlesShardScorer({ Osq2bFastScanScorer, scoreEverettPcaRows });',
    'export default createTitlesShardWorker({ shardBytes, scorer });',
    '',
  ].join('\n');
  writeFileSync(join(stageDir, 'entry.ts'), entrySource, 'utf8');

  const configText = renderShardConfig(templateText, {
    __SHARD_MAIN__: 'entry.ts',
    __SHARD_ID__: String(shardEntry.shardId),
    __SHARD_COUNT__: String(numShards),
    __SHARD_CODEC__: codecTag,
    __RELEASE_TAG__: releaseTag,
  });
  writeFileSync(join(stageDir, 'wrangler.jsonc'), configText, 'utf8');
}

async function runBounded(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

export async function checkHealth(url, userAgent, expectedShardId, expectedReleaseDigest) {
  const res = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': userAgent },
  });
  const body = await res.json().catch(() => null);
  const ok =
    res.ok &&
    body?.ok === true &&
    body.shardId === expectedShardId &&
    body.releaseDigest === expectedReleaseDigest;
  return { ok, status: res.status, body };
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node viewer/search-server/scripts/deploy-titles-shards.mjs [options]',
      '',
      'Options:',
      '  --manifest <path>             Path to shards_manifest.json (required)',
      '  --shard-dir <dir>             Directory containing shard_*.bin (default: dirname(manifest))',
      '  --wasm-dir <dir>              Directory containing vpack_wasm.js & vpack_wasm_bg.wasm (required)',
      '  --template <path>             Wrangler template JSONC path',
      '  --wrangler <bin>              Wrangler executable path (default: wrangler)',
      '  --shards <0,1,...>            Subset of shard IDs for canary deploys',
      `  --concurrency <1..${MAX_CONCURRENCY}>          Parallel deploys (default: ${DEFAULT_CONCURRENCY})`,
      `  --max-gzip-bytes <bytes>      Compressed upload ceiling (default: ${DEFAULT_MAX_GZIP_BYTES})`,
      '  --dry-run                     Bundle with wrangler --dry-run and check <= 10 MiB gzip',
      '  --deploy                      Deploy staged shard Workers',
      '  --health-url-template <url>   Optional health check URL with {id} placeholder',
      '  --warm                        Run warm-us-pops.mjs after deploy (requires --warm-endpoint)',
      '  --warm-endpoint <url>         Target endpoint for warm-us-pops.mjs',
      '  --warm-queries <file>         Optional queries file for warm-us-pops.mjs',
      '  --user-agent <ua>             Explicit User-Agent header',
      '  -h, --help                    Show help',
      '',
    ].join('\n'),
  );
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }
  if (!opts.manifest) throw new Error('--manifest is required');
  if (!opts.wasmDir) throw new Error('--wasm-dir is required');
  if (!opts.dryRun && !opts.deploy) {
    throw new Error('Specify --dry-run or --deploy');
  }
  if (opts.warm && !opts.warmEndpoint) {
    throw new Error('--warm requires --warm-endpoint');
  }

  const shardDir = opts.shardDir ?? dirname(opts.manifest);
  const { manifest, codecTag, byId } = loadAndValidateManifest(opts.manifest, shardDir);
  assertRegularFile(opts.template, 'template');
  const templateText = readFileSync(opts.template, 'utf8');
  const selectedIds = opts.shards ?? [...byId.keys()].sort((a, b) => a - b);
  for (const id of selectedIds) {
    if (!byId.has(id)) throw new Error(`Shard ID ${id} missing from shards_manifest.json`);
  }

  const searchServerDir = resolve(import.meta.dirname, '..');
  const releaseTag = String(manifest.releaseDigest).slice(0, 16);
  const workRoot = mkdtempSync(join(tmpdir(), 'ddk-titles-shards-'));
  try {
    const receipts = await runBounded(selectedIds, opts.concurrency, async (shardId) => {
      const shardEntry = byId.get(shardId);
      const stageDir = mkdtempSync(join(workRoot, `s${shardId}-`));
      const outDir = join(stageDir, 'out');
      stageShardBundle({
        stageDir,
        shardEntry,
        numShards: Number(manifest.numShards),
        wasmDir: opts.wasmDir,
        templateText,
        codecTag,
        releaseTag,
        searchServerDir,
      });

      const dryArgs = ['deploy', '--config', 'wrangler.jsonc', '--dry-run', '--outdir', outDir];
      await execFileAsync(opts.wrangler, dryArgs, { cwd: stageDir, timeout: 180_000 });
      const size = measureDirGzipBytes(outDir);
      if (size.totalGzip > opts.maxGzipBytes) {
        throw new Error(
          `Shard ${shardId} compressed bundle ${size.totalGzip} B exceeds cap ${opts.maxGzipBytes} B`,
        );
      }

      let deployed = false;
      let health = null;
      if (opts.deploy) {
        await execFileAsync(opts.wrangler, ['deploy', '--config', 'wrangler.jsonc'], {
          cwd: stageDir,
          timeout: 300_000,
        });
        deployed = true;
        if (opts.healthUrlTemplate) {
          const url = opts.healthUrlTemplate.replaceAll('{id}', String(shardId));
          health = await checkHealth(url, opts.userAgent, shardId, manifest.releaseDigest);
          if (!health.ok) {
            throw new Error(`Shard ${shardId} /health failed (HTTP ${health.status})`);
          }
        }
      }
      return {
        shardId,
        workerName: `ddk-titles-shard-${shardId}`,
        codec: manifest.codec,
        releaseDigest: manifest.releaseDigest,
        rawBundleBytes: size.totalRaw,
        gzipBundleBytes: size.totalGzip,
        marginBytes: opts.maxGzipBytes - size.totalGzip,
        dryRunOnly: !deployed,
        deployed,
        ...(health ? { health } : {}),
      };
    });

    if (opts.deploy && opts.warm) {
      const warmScript = join(import.meta.dirname, 'warm-us-pops.mjs');
      if (!existsSync(warmScript)) throw new Error('warm-us-pops.mjs not found');
      const warmArgs = [
        warmScript,
        '--endpoint',
        opts.warmEndpoint,
        '--user-agent',
        opts.userAgent,
      ];
      if (opts.warmQueries) warmArgs.push('--queries', opts.warmQueries);
      await execFileAsync(process.execPath, warmArgs, { timeout: 120_000 });
    }

    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          mode: opts.deploy ? 'deploy' : 'dry-run',
          releaseDigest: manifest.releaseDigest,
          maxGzipBytes: opts.maxGzipBytes,
          shards: receipts.sort((a, b) => a.shardId - b.shardId),
        },
        null,
        2,
      ) + '\n',
    );
    return 0;
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

const isCli =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(
        `deploy-titles-shards error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
