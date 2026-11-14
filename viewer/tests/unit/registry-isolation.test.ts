import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { CatalogStore, ViewerError } from '../../src/server/catalog-store';
import { CatalogAccess } from '../../src/server/access';
import {
  loadOperatorOwnerConfig,
  DEFAULT_DOCSPEC_BINARY,
} from '../../src/server/docspec-owner';
import { fixturePins } from '../../src/server/fixture-pins';
import { commerceRegistration } from '../../src/server/commerce-native';

test('local mode: missing executable on one owner isolates to that catalog while keeping independent catalogs usable', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ddk-iso-missing-'));
  try {
    const configPath = join(tmp, 'owners.json');
    const absentBinary = join(tmp, 'deliberately-absent-docspec');
    await writeFile(
      configPath,
      JSON.stringify({
        catalogs: [
          {
            id: 'catalog-missing-bin',
            directory: commerceRegistration.directory,
            lockSha256: commerceRegistration.lockSha256,
            docspecBinary: absentBinary,
            permittedRoots: [commerceRegistration.directory],
          },
        ],
      }),
      'utf8',
    );

    // 1. Loading config must not throw an unhandled exception
    const loaded = await loadOperatorOwnerConfig(configPath, 'local');
    assert.equal(loaded.registrations.length, 1);
    assert.equal(loaded.owners.size, 0);
    assert.equal(loaded.unavailableOwners.size, 1);
    const unavail = loaded.unavailableOwners.get('catalog-missing-bin');
    assert.ok(unavail);
    assert.equal(unavail.code, 'owner_unavailable');
    assert.match(unavail.message, /Configured DocSpec executable not found/);

    // 2. Independent catalog metadata and queries in CatalogStore/CatalogAccess remain fully usable
    const watershedPin = fixturePins.find((p) => p.id === 'watershed')!;
    const store = new CatalogStore(
      [
        {
          ...watershedPin,
          navigationLabel: 'Watershed observatory',
          directory: resolve('fixtures/watershed'),
          mode: 'fixture',
        },
        ...loaded.registrations,
      ],
      'local',
    );

    const watershedSnap = await store.snapshot('watershed');
    assert.equal(watershedSnap.catalog.id, 'urn:ddk-viewer:fixture:watershed:catalog');
    assert.equal(watershedSnap.catalog.datasets.length, 2);

    const access = new CatalogAccess(store, loaded.owners, {
      unavailableOwners: loaded.unavailableOwners,
    });

    // Independent fixture snapshot and read/query capabilities are active
    const accessWatershedSnap = await access.snapshot('watershed');
    assert.equal(accessWatershedSnap.capabilities.read, true);
    assert.equal(accessWatershedSnap.capabilities.query, true);

    const watershedRead = await access.read({
      catalogId: 'watershed',
      catalogSha256: watershedSnap.identity.catalogSha256,
      datasetId: 'urn:ddk-viewer:fixture:watershed:dataset:observations',
      versionId: 'urn:ddk-viewer:fixture:watershed:observations:v1',
      representationId: 'urn:ddk-viewer:fixture:watershed:observations:v1:json',
      limit: 5,
    });
    assert.equal(watershedRead.status, 'ok');
    assert.ok(watershedRead.rows.length > 0);

    const watershedQuery = await access.query({
      catalogId: 'watershed',
      catalogSha256: watershedSnap.identity.catalogSha256,
      recipeId: 'urn:ddk-viewer:fixture:watershed:recipe:minimum',
      bindings: {
        records: {
          datasetId: 'urn:ddk-viewer:fixture:watershed:dataset:observations',
          versionId: 'urn:ddk-viewer:fixture:watershed:observations:v1',
          representationId: 'urn:ddk-viewer:fixture:watershed:observations:v1:json',
        },
      },
      parameters: { minimum_concentration: '1.0' },
      limit: 5,
    });
    assert.equal(watershedQuery.status, 'ok');
    assert.ok(watershedQuery.rows.length > 0);

    // 3. Affected catalog exposes actionable unavailable/refused results without claiming successful empty data
    const missingSnap = await access.snapshot('catalog-missing-bin');
    assert.equal(missingSnap.capabilities.read, false);
    assert.equal(missingSnap.capabilities.query, false);
    assert.match(missingSnap.capabilities.reason!, /The configured local owner is unavailable/);
    assert.match(missingSnap.capabilities.reason!, /Configured DocSpec executable not found/);

    const dailyRevenueDataset = 'urn:example:commerce:dataset:daily-revenue';
    const dailyRevenueVersion = 'urn:ddk:file-version:667e1cdb71e36ebef8639a894100bcc50d3ab83bc4c02f18ab2e3f9a6f71eb24';
    const dailyRevenueRep = 'urn:ddk:representation:eb5fc8380425c98005ccda57f9ac4f399e348daf008fd0812252028352e4965d';

    const missingRead = await access.read({
      catalogId: 'catalog-missing-bin',
      catalogSha256: missingSnap.identity.catalogSha256,
      datasetId: dailyRevenueDataset,
      versionId: dailyRevenueVersion,
      representationId: dailyRevenueRep,
      limit: 10,
    });
    assert.equal(missingRead.status, 'refused');
    assert.equal(missingRead.returned, 0);
    assert.deepEqual(missingRead.rows, []);
    assert.match(missingRead.reason!, /The configured local owner is unavailable/);
    assert.match(missingRead.reason!, /Configured DocSpec executable not found/);

    const missingQuery = await access.query({
      catalogId: 'catalog-missing-bin',
      catalogSha256: missingSnap.identity.catalogSha256,
      recipeId: 'urn:example:commerce:recipe:checked-revenue',
      bindings: {
        daily_revenue: {
          datasetId: dailyRevenueDataset,
          versionId: dailyRevenueVersion,
          representationId: dailyRevenueRep,
        },
      },
      parameters: {},
      limit: 10,
    });
    assert.equal(missingQuery.status, 'refused');
    assert.equal(missingQuery.returned, 0);
    assert.deepEqual(missingQuery.rows, []);
    assert.match(missingQuery.reason!, /The configured local owner is unavailable/);
    assert.match(missingQuery.reason!, /Configured DocSpec executable not found/);

    const missingSql = await access.sql({
      catalogId: 'catalog-missing-bin',
      catalogSha256: missingSnap.identity.catalogSha256,
      bindings: {
        daily_revenue: {
          datasetId: dailyRevenueDataset,
          versionId: dailyRevenueVersion,
          representationId: dailyRevenueRep,
        },
      },
      sql: 'SELECT * FROM daily_revenue LIMIT 1;',
      limit: 1,
    });
    assert.equal(missingSql.status, 'refused');
    assert.equal(missingSql.returned, 0);
    assert.deepEqual(missingSql.rows, []);
    assert.match(missingSql.reason!, /The configured local owner is unavailable/);

    await assert.rejects(
      access.evidence({
        catalogId: 'catalog-missing-bin',
        catalogSha256: missingSnap.identity.catalogSha256,
        record: { uri: 'urn:example:commerce:evidence:1', sha256: 'a'.repeat(64) },
      }),
      (err: any) => err?.code === 'owner_unavailable',
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('local mode: changed catalog on one owner isolates to that catalog while keeping independent catalogs usable', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ddk-iso-changed-'));
  try {
    const configPath = join(tmp, 'owners.json');
    await writeFile(
      configPath,
      JSON.stringify({
        catalogs: [
          {
            id: 'catalog-changed-lock',
            directory: commerceRegistration.directory,
            lockSha256: '0000000000000000000000000000000000000000000000000000000000000000',
            docspecBinary: DEFAULT_DOCSPEC_BINARY,
            permittedRoots: [commerceRegistration.directory],
          },
        ],
      }),
      'utf8',
    );

    const loaded = await loadOperatorOwnerConfig(configPath, 'local');
    assert.equal(loaded.registrations.length, 1);
    assert.equal(loaded.owners.size, 0);
    assert.equal(loaded.unavailableOwners.size, 1);
    const unavail = loaded.unavailableOwners.get('catalog-changed-lock');
    assert.ok(unavail);
    assert.equal(unavail.code, 'integrity_mismatch');
    assert.match(unavail.message, /The catalog\.lock\.json digest differs from lockSha256/);

    const watershedPin = fixturePins.find((p) => p.id === 'watershed')!;
    const store = new CatalogStore(
      [
        {
          ...watershedPin,
          navigationLabel: 'Watershed observatory',
          directory: resolve('fixtures/watershed'),
          mode: 'fixture',
        },
        ...loaded.registrations,
      ],
      'local',
    );

    // Independent catalog is completely unaffected
    const watershedSnap = await store.snapshot('watershed');
    assert.equal(watershedSnap.catalog.id, 'urn:ddk-viewer:fixture:watershed:catalog');

    const access = new CatalogAccess(store, loaded.owners, {
      unavailableOwners: loaded.unavailableOwners,
    });

    const accessWatershedSnap = await access.snapshot('watershed');
    assert.equal(accessWatershedSnap.capabilities.read, true);

    // Affected catalog snapshot throws integrity_mismatch on metadata load (because lock changed)
    await assert.rejects(
      access.snapshot('catalog-changed-lock'),
      (err: any) => err?.code === 'integrity_mismatch',
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('local mode: startup failure on one owner isolates to that catalog while keeping independent catalogs usable', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ddk-iso-fail-'));
  try {
    const brokenScript = join(tmp, 'crashing-worker.sh');
    await writeFile(brokenScript, '#!/bin/sh\necho "Simulated worker crash" >&2\nexit 1\n', 'utf8');
    await chmod(brokenScript, 0o755);

    const configPath = join(tmp, 'owners.json');
    await writeFile(
      configPath,
      JSON.stringify({
        catalogs: [
          {
            id: 'catalog-crashing-worker',
            directory: commerceRegistration.directory,
            lockSha256: commerceRegistration.lockSha256,
            docspecBinary: brokenScript,
            permittedRoots: [commerceRegistration.directory],
          },
        ],
      }),
      'utf8',
    );

    const loaded = await loadOperatorOwnerConfig(configPath, 'local');
    assert.equal(loaded.registrations.length, 1);
    assert.equal(loaded.owners.size, 0);
    assert.equal(loaded.unavailableOwners.size, 1);
    const unavail = loaded.unavailableOwners.get('catalog-crashing-worker');
    assert.ok(unavail);
    assert.equal(unavail.code, 'owner_unavailable');
    assert.match(unavail.message, /Owner worker exited|Failed to start owner worker|DocSpec worker exited/);

    const watershedPin = fixturePins.find((p) => p.id === 'watershed')!;
    const store = new CatalogStore(
      [
        {
          ...watershedPin,
          navigationLabel: 'Watershed observatory',
          directory: resolve('fixtures/watershed'),
          mode: 'fixture',
        },
        ...loaded.registrations,
      ],
      'local',
    );

    const access = new CatalogAccess(store, loaded.owners, {
      unavailableOwners: loaded.unavailableOwners,
    });

    // Independent catalog is usable
    const watershedSnap = await access.snapshot('watershed');
    assert.equal(watershedSnap.capabilities.read, true);

    // Affected catalog exposes actionable refusal with startup failure message
    const crashingSnap = await access.snapshot('catalog-crashing-worker');
    assert.equal(crashingSnap.capabilities.read, false);
    assert.equal(crashingSnap.capabilities.query, false);
    assert.match(crashingSnap.capabilities.reason!, /The configured local owner is unavailable/);
    assert.match(crashingSnap.capabilities.reason!, /Owner worker exited|Failed to start owner worker|DocSpec worker exited/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('public mode: owner config attaches no owner adapters and independent catalogs remain usable', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ddk-iso-pub-'));
  try {
    const configPath = join(tmp, 'owners.json');
    const absentBinary = join(tmp, 'deliberately-absent-docspec');
    await writeFile(
      configPath,
      JSON.stringify({
        catalogs: [
          {
            id: 'catalog-pub-missing-bin',
            directory: resolve('fixtures/grants'),
            lockSha256: '38012075f96f84c8f5db64e629e4654b395670c948c464c3f38c2e5505929f76',
            docspecBinary: absentBinary,
            permittedRoots: [resolve('fixtures/grants')],
          },
        ],
      }),
      'utf8',
    );

    const loaded = await loadOperatorOwnerConfig(configPath, 'public');
    assert.equal(loaded.registrations.length, 1);
    assert.equal(loaded.owners.size, 0);
    assert.equal(loaded.unavailableOwners.size, 0);

    const watershedPin = fixturePins.find((p) => p.id === 'watershed')!;
    const store = new CatalogStore(
      [
        {
          ...watershedPin,
          navigationLabel: 'Watershed observatory',
          directory: resolve('fixtures/watershed'),
          mode: 'fixture',
        },
        ...loaded.registrations,
      ],
      'public',
    );

    const access = new CatalogAccess(store, loaded.owners);
    const snap = await access.snapshot('catalog-pub-missing-bin');
    assert.equal(snap.capabilities.read, false);
    assert.equal(snap.capabilities.query, false);
    assert.match(snap.capabilities.reason!, /Reading records and running queries are not connected/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('malformed configuration: fails configuration checks immediately', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ddk-iso-malformed-'));
  try {
    // 1. Malformed JSON
    const malformedJson = join(tmp, 'malformed.json');
    await writeFile(malformedJson, '{\n', 'utf8');
    await assert.rejects(
      loadOperatorOwnerConfig(malformedJson, 'local'),
      (err: any) => err instanceof SyntaxError || err instanceof ViewerError,
    );

    // 2. Not an array or { catalogs: [...] }
    const notArray = join(tmp, 'not-array.json');
    await writeFile(notArray, JSON.stringify({ notCatalogs: 123 }), 'utf8');
    await assert.rejects(
      loadOperatorOwnerConfig(notArray, 'local'),
      (err: any) => err?.code === 'invalid_registration',
    );

    // 3. Entry missing string id
    const missingId = join(tmp, 'missing-id.json');
    await writeFile(
      missingId,
      JSON.stringify([{ directory: resolve('fixtures/grants'), lockSha256: 'a'.repeat(64) }]),
      'utf8',
    );
    await assert.rejects(
      loadOperatorOwnerConfig(missingId, 'local'),
      (err: any) => err?.code === 'invalid_registration',
    );

    // 4. Duplicate catalog id
    const dupId = join(tmp, 'dup-id.json');
    await writeFile(
      dupId,
      JSON.stringify([
        { id: 'dup', directory: resolve('fixtures/grants'), lockSha256: 'a'.repeat(64) },
        { id: 'dup', directory: resolve('fixtures/grants'), lockSha256: 'b'.repeat(64) },
      ]),
      'utf8',
    );
    await assert.rejects(
      loadOperatorOwnerConfig(dupId, 'local'),
      (err: any) => err?.code === 'invalid_registration' && /Duplicate catalog id/.test(err.message),
    );

    // 5. Invalid lockSha256 (not 64-hex)
    const badSha = join(tmp, 'bad-sha.json');
    await writeFile(
      badSha,
      JSON.stringify([
        { id: 'bad-sha', directory: resolve('fixtures/grants'), lockSha256: 'not-hex' },
      ]),
      'utf8',
    );
    await assert.rejects(
      loadOperatorOwnerConfig(badSha, 'local'),
      (err: any) => err?.code === 'invalid_registration' && /64-hex lockSha256/.test(err.message),
    );

    // 6. Relative retainReceiptsDir
    const relReceipts = join(tmp, 'rel-receipts.json');
    await writeFile(
      relReceipts,
      JSON.stringify([
        {
          id: 'rel-rec',
          directory: resolve('fixtures/grants'),
          lockSha256: 'a'.repeat(64),
          retainReceiptsDir: 'relative/path',
        },
      ]),
      'utf8',
    );
    await assert.rejects(
      loadOperatorOwnerConfig(relReceipts, 'local'),
      (err: any) => err?.code === 'invalid_registration' && /retainReceiptsDir must be an absolute/.test(err.message),
    );

    // 7. Relative permittedRoots
    const relRoots = join(tmp, 'rel-roots.json');
    await writeFile(
      relRoots,
      JSON.stringify([
        {
          id: 'rel-roots',
          directory: resolve('fixtures/grants'),
          lockSha256: 'a'.repeat(64),
          permittedRoots: ['relative/root'],
        },
      ]),
      'utf8',
    );
    await assert.rejects(
      loadOperatorOwnerConfig(relRoots, 'local'),
      (err: any) => err?.code === 'invalid_registration' && /Every permittedRoot must be an absolute/.test(err.message),
    );

    // 8. Relative docspecBinary
    const relBin = join(tmp, 'rel-bin.json');
    await writeFile(
      relBin,
      JSON.stringify([
        {
          id: 'rel-bin',
          directory: resolve('fixtures/grants'),
          lockSha256: 'a'.repeat(64),
          docspecBinary: 'relative/docspec',
          permittedRoots: [resolve('fixtures/grants')],
        },
      ]),
      'utf8',
    );
    await assert.rejects(
      loadOperatorOwnerConfig(relBin, 'local'),
      (err: any) => err?.code === 'invalid_registration' && /docspecBinary must be an absolute path/.test(err.message),
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('local mode: omitted docspecBinary with absent default/env binary records unavailableOwners cleanly', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ddk-iso-omitted-'));
  const priorEnv = process.env.DDK_VIEWER_DOCSPEC_BINARY;
  try {
    const configPath = join(tmp, 'owners.json');
    const grantsDir = resolve(process.cwd(), 'fixtures/grants');
    const grantsLockSha = '38012075f96f84c8f5db64e629e4654b395670c948c464c3f38c2e5505929f76';
    await writeFile(
      configPath,
      JSON.stringify({
        catalogs: [
          {
            id: 'omitted-binary-owner',
            directory: grantsDir,
            lockSha256: grantsLockSha,
            permittedRoots: [grantsDir],
          },
        ],
      }),
      'utf8',
    );
    process.env.DDK_VIEWER_DOCSPEC_BINARY = join(tmp, 'deliberately-absent-docspec');
    const loaded = await loadOperatorOwnerConfig(configPath, 'local');
    assert.equal(loaded.registrations.length, 1);
    assert.equal(loaded.owners.size, 0);
    assert.equal(loaded.unavailableOwners.get('omitted-binary-owner')?.code, 'owner_unavailable');
  } finally {
    if (priorEnv === undefined) {
      delete process.env.DDK_VIEWER_DOCSPEC_BINARY;
    } else {
      process.env.DDK_VIEWER_DOCSPEC_BINARY = priorEnv;
    }
    await rm(tmp, { recursive: true, force: true });
  }
});

test('end-to-end registry: local_with_missing_owner leaves registry loaded and independent discovery working', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ddk-iso-e2e-'));
  try {
    const grantsDir = resolve(process.cwd(), 'fixtures/grants');
    const badOwnerConfig = join(tmp, 'unavailable-owner.json');
    await writeFile(
      badOwnerConfig,
      JSON.stringify({
        catalogs: [
          {
            id: 'unavailable-owner',
            directory: grantsDir,
            lockSha256: '38012075f96f84c8f5db64e629e4654b395670c948c464c3f38c2e5505929f76',
            docspecBinary: join(tmp, 'deliberately-absent-docspec'),
            permittedRoots: [grantsDir],
          },
        ],
      }),
      'utf8',
    );
    const probePath = join(tmp, 'registry-probe.mjs');
    await writeFile(
      probePath,
      [
        "import { pathToFileURL } from 'node:url';",
        'try {',
        '  const registry = await import(pathToFileURL(process.env.PROBE_REGISTRY).href);',
        "  const snapshot = await registry.store.snapshot('watershed');",
        '  console.log(JSON.stringify({',
        "    registry: 'loaded',",
        '    independentCatalog: snapshot.catalog.id,',
        '    datasets: snapshot.catalog.datasets.length,',
        '  }));',
        '} catch (error) {',
        '  console.log(JSON.stringify({',
        "    registry: 'rejected',",
        '    code: error?.code,',
        '    message: error?.message,',
        '  }));',
        '}',
      ].join('\n'),
      'utf8',
    );
    const registryPath = resolve(process.cwd(), 'src/server/registry.ts');

    const run = spawnSync(
      process.execPath,
      ['--import', resolve('node_modules/tsx/dist/loader.mjs'), probePath],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DDK_VIEWER_AUDIENCE: 'local',
          DDK_VIEWER_OWNER_CONFIG: badOwnerConfig,
          PROBE_REGISTRY: registryPath,
        },
        encoding: 'utf8',
      },
    );

    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    const result = JSON.parse(run.stdout.trim());
    assert.equal(result.registry, 'loaded');
    assert.equal(result.independentCatalog, 'urn:ddk-viewer:fixture:watershed:catalog');
    assert.equal(result.datasets, 2);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
