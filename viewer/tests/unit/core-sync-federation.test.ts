import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { exactStringify } from '../../src/domain/exact';
import type { Catalog } from '../../src/domain/types';
import { CatalogStore, LIMITS, sha256, type CatalogRegistration } from '../../src/server/catalog-store';
import { loadImpact, MAX_ARTIFACT_BYTES } from '../../src/server/impact';

async function buildCatalogDir(
  dir: string,
  catalogWithoutFiles: Omit<Catalog, 'files' | 'runs'> & { runs?: Catalog['runs'] },
  opts: {
    companions?: Record<string, string>;
    extraLockInputCount?: number;
  } = {},
): Promise<{ lockSha256: string; catalogSha256: string }> {
  await mkdir(dir, { recursive: true });
  const report = {
    specVersion: '0.1',
    kind: 'report',
    id: `${catalogWithoutFiles.id}:report`,
    version: catalogWithoutFiles.version,
    decision: 'passed',
    checks: [
      {
        id: 'core-check',
        requirement: 'DDK-CATALOG-001',
        group: 'catalog.qualification',
        subject: catalogWithoutFiles.project.id,
        status: 'passed',
        required: true,
        applicable: true,
        evidence: 'declared',
        reason: 'Synthetic test catalog.',
        diagnostics: [],
      },
    ],
  };
  const reportBytes = Buffer.from(JSON.stringify(report) + '\n');
  const reportSha = sha256(reportBytes);
  await writeFile(join(dir, 'catalog.report.json'), reportBytes);

  const companionFiles: { path: string; sha256: string; role: string }[] = [
    { path: 'catalog.report.json', sha256: reportSha, role: 'report' },
  ];
  for (const [relPath, content] of Object.entries(opts.companions ?? {})) {
    const full = join(dir, relPath);
    await mkdir(dirname(full), { recursive: true });
    const buf = Buffer.from(content, 'utf8');
    await writeFile(full, buf);
    companionFiles.push({
      path: relPath,
      sha256: sha256(buf),
      role: relPath.endsWith('.sql') ? 'recipe' : 'metadata',
    });
  }

  const fullCatalog: Catalog = {
    ...catalogWithoutFiles,
    runs: catalogWithoutFiles.runs ?? [],
    files: companionFiles,
  };
  const catalogBytes = Buffer.from(exactStringify(fullCatalog) + '\n');
  const catalogSha = sha256(catalogBytes);
  await writeFile(join(dir, 'catalog.ddk.json'), catalogBytes);

  const lockInputs = [...companionFiles];
  const extraInputs = opts.extraLockInputCount ?? 0;
  for (let i = 0; i < extraInputs; i++) {
    lockInputs.push({
      path: `inputs/definition-${String(i).padStart(4, '0')}.json`,
      sha256: sha256(Buffer.from(`input-${i}`)),
      role: 'definition',
    });
  }

  const lock = {
    specVersion: '0.1',
    kind: 'lock',
    id: `${fullCatalog.id}:lock`,
    version: fullCatalog.version,
    project: fullCatalog.project.id,
    catalogOptions: { audience: fullCatalog.audience, exports: [] },
    files: lockInputs,
    extensions: {
      'urn:ddk:catalog:output-set': [
        { path: 'catalog.ddk.json', sha256: catalogSha, role: 'catalog' },
        ...companionFiles,
      ],
    },
  };
  const lockBytes = Buffer.from(JSON.stringify(lock) + '\n');
  const lockSha = sha256(lockBytes);
  await writeFile(join(dir, 'catalog.lock.json'), lockBytes);
  return { lockSha256: lockSha, catalogSha256: catalogSha };
}

test('RG-2 lifts toy diorama caps: admits 350+ lock files / 220+ companions and compares >3.8 MiB impact catalogs without 413', async () => {
  assert.equal(LIMITS.files, 2048);
  assert.equal(LIMITS.fileBytes, 16 * 1024 * 1024);
  assert.equal(LIMITS.retainedBytes, 128 * 1024 * 1024);
  assert.equal(LIMITS.lockBytes, 4 * 1024 * 1024);
  assert.equal(MAX_ARTIFACT_BYTES, 16 * 1024 * 1024);

  const tmp = await mkdtemp(join(tmpdir(), 'ddk-rg2-scale-'));
  try {
    const catDir = join(tmp, 'spicy-scale');
    const impactDir = join(tmp, 'impact');
    await mkdir(impactDir, { recursive: true });

    const companions: Record<string, string> = {};
    for (let i = 0; i < 220; i++) {
      companions[`companions/item-${String(i).padStart(4, '0')}.sql`] =
        `SELECT ${i} AS idx;\n`;
    }

    // Pad description strings so catalog.ddk.json exceeds 3.9 MiB (matching real 3.8 MB SpicyRegs)
    const largePad = 'Federal docket regulatory summary block. '.repeat(2600); // ~106 KB
    const datasets = Array.from({ length: 40 }, (_, idx) => ({
      id: `urn:test:spicy:dataset:ds-${idx}`,
      alias: `ds-${idx}`,
      title: `Regulatory Dataset ${idx}`,
      role: 'derived',
      origin: 'derived' as const,
      rowMeaning: `One regulatory docket row (${idx}).`,
      description: `Dataset ${idx}: ${largePad}`,
      definition: {
        contractId: `urn:test:spicy:contract:${idx}`,
        object: `ds_${idx}`,
        version: '1.0.0',
        source: { uri: `urn:test:def:${idx}`, sha256: 'a'.repeat(64) },
      },
    }));

    const baseCatalogShape: Omit<Catalog, 'files'> = {
      specVersion: '0.1',
      kind: 'catalog',
      id: 'urn:test:spicy:catalog',
      version: '1.0.0',
      audience: 'public',
      project: { id: 'urn:test:spicy:project', version: '1.0.0' },
      sourceInventory: [{ uri: 'urn:test:src', sha256: '1'.repeat(64), role: 'project' }],
      adapters: [{ id: 'ddk.catalog', version: '0.1.0' }],
      products: [],
      datasets,
      identities: [],
      relationships: [],
      recipes: [],
      versions: [],
      sources: [],
      representations: [],
      releases: [],
      selections: [],
      productions: [],
      runs: [],
      checks: [],
    };

    const { lockSha256, catalogSha256 } = await buildCatalogDir(catDir, baseCatalogShape, {
      companions,
      extraLockInputCount: 150, // 221 companions + 150 extra lock inputs = 371 lock files (> 64!)
    });

    const reg: CatalogRegistration = {
      id: 'spicy-scale',
      mode: 'application',
      navigationLabel: 'Spicy Scale',
      navigationDescription: '371 lock files + >3.9 MiB catalog.ddk.json',
      directory: catDir,
      lockSha256,
    };
    const store = new CatalogStore([reg], 'public');
    const snap = await store.snapshot('spicy-scale');
    assert.equal(snap.catalog.datasets.length, 40);
    assert.equal(snap.catalog.files.length, 221);

    // Write >3.9 MiB base.catalog.ddk.json and impact.report.json and verify loadImpact succeeds without 413
    const baseCatalogDoc = {
      ...baseCatalogShape,
      version: '0.9.0',
      files: [],
    };
    const baseBytes = Buffer.from(JSON.stringify(baseCatalogDoc) + '\n');
    assert.ok(baseBytes.byteLength > 3.8 * 1024 * 1024, `Expected >3.8 MiB, got ${baseBytes.byteLength}`);
    const baseSha = sha256(baseBytes);
    await writeFile(join(impactDir, 'base.catalog.ddk.json'), baseBytes);

    const impactReportDoc = {
      specVersion: '0.1',
      kind: 'report',
      summary: 'Comparison across 40 regulatory tables.',
    };
    const impactReportBytes = Buffer.from(JSON.stringify(impactReportDoc) + '\n');
    const impactReportSha = sha256(impactReportBytes);
    await writeFile(join(impactDir, 'impact.report.json'), impactReportBytes);

    const bindingDoc = {
      baseCatalogSha256: baseSha,
      candidateCatalogSha256: catalogSha256,
      reportSha256: impactReportSha,
    };
    const bindingBytes = Buffer.from(JSON.stringify(bindingDoc) + '\n');
    const bindingSha = sha256(bindingBytes);
    await writeFile(join(impactDir, 'binding.json'), bindingBytes);

    const impactResult = await loadImpact(
      store,
      [{ catalogId: 'spicy-scale', directory: impactDir, bindingSha256: bindingSha }],
      'spicy-scale',
      catalogSha256,
    );
    assert.equal(impactResult.available, true);
    if (impactResult.available) {
      assert.equal(impactResult.base.version, '0.9.0');
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
