/**
 * Stages an external search/graph Worker engine and optional runtime asset folders (such as a WASM
 * package) into `engine.mjs` and `.engine/` with SHA-256 verification before `wrangler deploy`.
 *
 * Neither `engine.mjs` nor `.engine/` is tracked by Git; see `viewer/docs/adapters.md`.
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const HEX64 = /^[0-9a-f]{64}$/;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function assertSafeRelPath(rel, label) {
  if (
    typeof rel !== 'string' ||
    !rel ||
    rel.includes('\\') ||
    rel.includes('\0') ||
    isAbsolute(rel) ||
    rel.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    fail(`Unsafe ${label}: ${rel}`);
  }
  return rel;
}

function parseArgs(argv) {
  const opts = {
    dest: import.meta.dirname,
    engineEntry: undefined,
    wasmDirs: [],
    assets: [],
    manifest: undefined,
    check: false,
    clean: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--clean') opts.clean = true;
    else if (arg === '--dest') opts.dest = argv[++i];
    else if (arg === '--engine-entry') opts.engineEntry = argv[++i];
    else if (arg === '--wasm-dir') opts.wasmDirs.push(argv[++i]);
    else if (arg === '--asset') opts.assets.push(argv[++i]);
    else if (arg === '--manifest') opts.manifest = argv[++i];
    else {
      fail(
        'Usage: node stage.mjs (--engine-entry <file> [--wasm-dir <dir>]... [--asset <src>:<dest-rel>]... [--manifest <json>] | --check --manifest <json> | --clean) [--dest <dir>]',
      );
    }
  }
  return opts;
}

function walkFiles(root, prefix = '') {
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const found = [];
  for (const entry of entries) {
    const full = join(root, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) fail(`Refusing symlink in staged source: ${rel}`);
    if (st.isDirectory()) found.push(...walkFiles(full, rel));
    else if (st.isFile()) found.push({ full, rel, size: st.size, sha256: sha256File(full) });
  }
  return found;
}

function readManifest(path) {
  const raw = JSON.parse(readFileSync(resolve(path), 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('SHA-256 manifest must be a JSON object mapping relative paths to 64-hex digests.');
  }
  const entries = Object.entries(raw);
  if (!entries.length) fail('SHA-256 manifest is empty.');
  const map = new Map();
  for (const [rel, digest] of entries) {
    assertSafeRelPath(rel, 'manifest path');
    if (rel !== 'engine.mjs' && !rel.startsWith('.engine/')) {
      fail(`Manifest entry must target engine.mjs or .engine/: ${rel}`);
    }
    if (typeof digest !== 'string' || !HEX64.test(digest)) {
      fail(`Manifest digest for ${rel} must be 64 lowercase hex characters.`);
    }
    map.set(rel, digest);
  }
  return map;
}

function collectStagedDigests(destRoot) {
  const found = new Map();
  const entryPath = join(destRoot, 'engine.mjs');
  if (!lstatSync(entryPath, { throwIfNoEntry: false })?.isFile()) {
    fail(`Missing staged file: engine.mjs in ${destRoot}`);
  }
  found.set('engine.mjs', {
    size: statSync(entryPath).size,
    sha256: sha256File(entryPath),
  });
  const engineDir = join(destRoot, '.engine');
  const dirStat = lstatSync(engineDir, { throwIfNoEntry: false });
  if (dirStat) {
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      fail('Staged .engine must be a regular directory, not a symlink.');
    }
    for (const file of walkFiles(engineDir)) {
      found.set(`.engine/${file.rel}`, { size: file.size, sha256: file.sha256 });
    }
  }
  return found;
}

function verifyAgainstManifest(actual, expected) {
  for (const [rel, want] of expected) {
    const got = actual.get(rel);
    if (!got) fail(`Missing staged file required by manifest: ${rel}`);
    if (got.sha256 !== want) {
      fail(`SHA-256 mismatch for ${rel}: expected ${want}, got ${got.sha256}`);
    }
  }
  for (const rel of actual.keys()) {
    if (!expected.has(rel)) fail(`Unexpected extra staged file not in manifest: ${rel}`);
  }
}

function stageIntoDir(destRoot, opts) {
  if (!opts.engineEntry) fail('Supply --engine-entry <path>.');
  const entrySrc = resolve(opts.engineEntry);
  if (lstatSync(entrySrc).isSymbolicLink() || !statSync(entrySrc).isFile()) {
    fail(`--engine-entry must be a regular file: ${opts.engineEntry}`);
  }
  const manifest = opts.manifest ? readManifest(opts.manifest) : undefined;
  const stageTmp = join(destRoot, `.staging-${process.pid}`);
  const entryTmp = join(stageTmp, 'engine.mjs');
  const engineTmp = join(stageTmp, '.engine');
  const targetEntry = join(destRoot, 'engine.mjs');
  const targetEngine = join(destRoot, '.engine');
  const backupEngine = join(destRoot, `.engine-prev-${process.pid}`);
  const backupEntry = join(destRoot, `.engine-entry-prev-${process.pid}`);

  rmSync(stageTmp, { recursive: true, force: true });
  mkdirSync(engineTmp, { recursive: true });
  try {
    copyFileSync(entrySrc, entryTmp);
    for (const rawDir of opts.wasmDirs) {
      if (!rawDir) fail('Missing path after --wasm-dir.');
      const srcDir = resolve(rawDir);
      if (lstatSync(srcDir).isSymbolicLink() || !statSync(srcDir).isDirectory()) {
        fail(`--wasm-dir must be a regular directory: ${rawDir}`);
      }
      const name = assertSafeRelPath(basename(srcDir), 'wasm-dir basename');
      // Reject symlinks before copying into staging.
      walkFiles(srcDir);
      cpSync(srcDir, join(engineTmp, name), { recursive: true, dereference: false });
    }
    for (const spec of opts.assets) {
      if (!spec || !spec.includes(':')) fail('--asset must use <src>:<dest-rel>.');
      const sepIdx = spec.lastIndexOf(':');
      const src = resolve(spec.slice(0, sepIdx));
      const destRel = assertSafeRelPath(spec.slice(sepIdx + 1), 'asset destination');
      const st = lstatSync(src);
      if (st.isSymbolicLink()) fail(`Refusing symlink asset: ${destRel}`);
      const outPath = resolve(engineTmp, destRel);
      if (!outPath.startsWith(resolve(engineTmp) + sep)) {
        fail(`Asset destination escapes .engine/: ${destRel}`);
      }
      mkdirSync(dirname(outPath), { recursive: true });
      if (st.isDirectory()) {
        walkFiles(src);
        cpSync(src, outPath, { recursive: true, dereference: false });
      } else {
        copyFileSync(src, outPath);
      }
    }
    const stagedDigests = collectStagedDigests(stageTmp);
    if (manifest) verifyAgainstManifest(stagedDigests, manifest);

    // Swap staged files into place with rollback on failure.
    const hadEntry = Boolean(lstatSync(targetEntry, { throwIfNoEntry: false }));
    const hadEngine = Boolean(lstatSync(targetEngine, { throwIfNoEntry: false }));
    let backedUpEntry = false;
    let backedUpEngine = false;
    let swappedEntry = false;
    let swappedEngine = false;
    try {
      if (hadEntry) {
        renameSync(targetEntry, backupEntry);
        backedUpEntry = true;
      }
      if (hadEngine) {
        renameSync(targetEngine, backupEngine);
        backedUpEngine = true;
      }
      renameSync(entryTmp, targetEntry);
      swappedEntry = true;
      renameSync(engineTmp, targetEngine);
      swappedEngine = true;
    } catch (error) {
      if (swappedEngine) rmSync(targetEngine, { recursive: true, force: true });
      if (swappedEntry) rmSync(targetEntry, { force: true });
      if (backedUpEngine && !lstatSync(targetEngine, { throwIfNoEntry: false })) {
        renameSync(backupEngine, targetEngine);
      }
      if (backedUpEntry && !lstatSync(targetEntry, { throwIfNoEntry: false })) {
        renameSync(backupEntry, targetEntry);
      }
      throw error;
    } finally {
      rmSync(backupEntry, { force: true });
      rmSync(backupEngine, { recursive: true, force: true });
    }
    const files = Object.fromEntries(
      [...stagedDigests.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([rel, info]) => [rel, info]),
    );
    console.log(JSON.stringify({ status: 'staged', dest: relative(process.cwd(), destRoot) || '.', files }, null, 2));
  } finally {
    rmSync(stageTmp, { recursive: true, force: true });
  }
}

const opts = parseArgs(process.argv.slice(2));
const destRoot = resolve(opts.dest);
if (opts.clean) {
  rmSync(join(destRoot, 'engine.mjs'), { force: true });
  rmSync(join(destRoot, '.engine'), { recursive: true, force: true });
  console.log(JSON.stringify({ status: 'cleaned', dest: relative(process.cwd(), destRoot) || '.' }));
} else if (opts.check) {
  if (!opts.manifest) fail('--check requires --manifest <path>.');
  const expected = readManifest(opts.manifest);
  const actual = collectStagedDigests(destRoot);
  verifyAgainstManifest(actual, expected);
  const files = Object.fromEntries(
    [...actual.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([rel, info]) => [rel, info]),
  );
  console.log(JSON.stringify({ status: 'verified', dest: relative(process.cwd(), destRoot) || '.', files }, null, 2));
} else {
  stageIntoDir(destRoot, opts);
}
