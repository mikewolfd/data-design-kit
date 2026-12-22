import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { CatalogSnapshot } from '../../src/domain/types';

test('adaptive browse defaults to top L4 spotlight, keeps L1-L3 product groups visible, folds DatasetSeries editions, unfolds during search, and passes Axe WCAG 2.2 AA', async ({
  page,
  request,
}) => {
  const base: CatalogSnapshot = await (await request.get('/api/catalogs/watershed')).json();
  const obs = structuredClone(base.catalog.datasets[0]!);
  const stn = structuredClone(base.catalog.datasets[1]!);

  const l4Summary = {
    ...structuredClone(obs),
    alias: 'answers/agency-scoreboard',
    id: 'urn:test:l4:scoreboard',
    title: 'Agency Scoreboard',
    role: 'application',
    tags: ['layer:answers', 'tier:flagship', 'grain:agency', 'elections'],
  };
  const courtOpinions = {
    ...structuredClone(stn),
    alias: 'court-opinions',
    id: 'urn:test:l1:opinions',
    title: 'Court Opinions',
    role: 'source_record',
    tags: ['origin:publisher', 'courts'],
  };
  const eavs2024 = {
    ...structuredClone(stn),
    alias: 'eavs-2024',
    id: 'urn:test:series:eavs-2024',
    title: 'EAVS Election Survey (2024)',
    role: 'source_record',
    series: { id: 'urn:test:series:eavs', edition: 2024, title: 'EAVS Survey' },
  };
  const eavs2026 = {
    ...structuredClone(stn),
    alias: 'eavs-2026',
    id: 'urn:test:series:eavs-2026',
    title: 'EAVS Election Survey (2026)',
    role: 'source_record',
    series: { id: 'urn:test:series:eavs', edition: 2026, title: 'EAVS Survey' },
  };

  // Place L1 and older series editions FIRST in catalog.datasets to verify P1-4 defaults to top L4 spotlight.
  base.catalog.datasets = [courtOpinions, eavs2024, eavs2026, l4Summary];
  base.catalog.products = [
    {
      id: 'urn:test:product:courts',
      alias: 'courts-product',
      name: 'Federal Courts',
      version: '1.0.0',
      definition: obs.definition.source,
      ports: [{ dataset: 'court-opinions', direction: 'output' }],
    },
    {
      id: 'urn:test:product:elections',
      alias: 'elections-product',
      name: 'Elections',
      version: '1.0.0',
      definition: obs.definition.source,
      ports: [
        { dataset: 'eavs-2024', direction: 'output' },
        { dataset: 'eavs-2026', direction: 'output' },
      ],
    },
  ];
  base.catalog.series = [
    {
      id: 'urn:test:series:eavs',
      title: 'EAVS Survey',
      members: [
        { dataset: 'eavs-2024', edition: 2024 },
        { dataset: 'eavs-2026', edition: 2026 },
      ],
    },
  ];
  const asm = base.catalog.extensions!['urn:ddk:catalog:assembly'] as any;
  asm.datasetDefinitions['answers/agency-scoreboard'] = asm.datasetDefinitions.observations;
  asm.datasetDefinitions['court-opinions'] = asm.datasetDefinitions.stations;
  asm.datasetDefinitions['eavs-2024'] = asm.datasetDefinitions.stations;
  asm.datasetDefinitions['eavs-2026'] = asm.datasetDefinitions.stations;

  await page.route('**/api/catalogs/watershed', (route) => route.fulfill({ json: base }));
  await page.route('**/api/read', (route) => route.abort('blockedbyclient'));
  await page.route('**/api/query', (route) => route.abort('blockedbyclient'));

  await page.goto('/workbench?catalog=watershed');
  // P1-4: Initial load opens on top L4 flagship rather than datasets[0] (Court Opinions).
  await expect(page.getByRole('heading', { name: 'Agency Scoreboard', exact: true })).toBeVisible();

  const nav = page.getByRole('navigation', { name: 'Datasets', exact: true });
  const flagship = nav.getByRole('group', { name: 'Flagship Answers (L4)', exact: true });
  const courts = nav.getByRole('group', { name: 'Federal Courts', exact: true });
  const elections = nav.getByRole('group', { name: 'Elections', exact: true });

  // Flagship Answers (L4) is pinned expanded at top AND L1-L3 Domain Product groups are visible below without clicking any toggle!
  await expect(flagship.getByRole('button', { name: /Agency Scoreboard/ })).toBeVisible();
  await expect(courts.getByRole('button', { name: /Court Opinions/ })).toBeVisible();
  await expect(elections.getByRole('button', { name: /EAVS Election Survey \(2026\)/ })).toBeVisible();

  // Series folds 2024 + 2026 under one head card (latest 2026 shown by default) with an accessible edition switcher.
  await expect(elections.getByRole('button')).toHaveCount(1);
  const editionSelect = elections.getByRole('combobox');
  await expect(editionSelect).toBeVisible();
  await editionSelect.selectOption('urn:test:series:eavs-2024');
  await expect(
    page.getByRole('heading', { name: 'EAVS Election Survey (2024)', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'EAVS Survey edition', exact: true })).toHaveValue(
    'urn:test:series:eavs-2024',
  );

  // P1-2: Active search skips series folding so searching "EAVS" renders BOTH editions 1:1 with Datasets 2.
  const search = page.getByRole('searchbox', { name: 'Search this catalog', exact: true });
  await search.fill('EAVS');
  await expect(page.locator('.nav-label [aria-live]')).toHaveText('2');
  await expect(nav.getByRole('button')).toHaveCount(2);
  await expect(nav.getByRole('button', { name: /EAVS Election Survey \(2024\)/ })).toBeVisible();
  await expect(nav.getByRole('button', { name: /EAVS Election Survey \(2026\)/ })).toBeVisible();
  await search.fill('');

  // Machine namespace tags never leak into the Topic dropdown.
  await page.locator('.sidebar-filters > summary').click();
  await page.getByText('More filters', { exact: true }).click();
  const topicOptions = await page
    .getByRole('combobox', { name: 'Topic', exact: true })
    .locator('option')
    .allTextContents();
  expect(topicOptions.some((o) => o.includes('elections'))).toBe(true);
  expect(topicOptions.some((o) => /^(layer|grain|origin|role|tier|visibility):/i.test(o))).toBe(false);

  // Zero Axe WCAG 2.0/2.1/2.2 AA violations.
  const axe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(axe.violations).toEqual([]);
});

test('P1-4 & P2-2: series-only catalog defaults to latest edition and truncated groups display Showing X of Y', async ({
  page,
  request,
}) => {
  const base: CatalogSnapshot = await (await request.get('/api/catalogs/watershed')).json();
  const stn = structuredClone(base.catalog.datasets[1]!);

  const eavs2024 = {
    ...structuredClone(stn),
    alias: 'eavs-2024',
    id: 'urn:test:series:eavs-2024',
    title: 'EAVS Survey (2024)',
    role: 'source_record',
    series: { id: 'urn:test:series:eavs', edition: 2024, title: 'EAVS Survey' },
  };
  const eavs2026 = {
    ...structuredClone(stn),
    alias: 'eavs-2026',
    id: 'urn:test:series:eavs-2026',
    title: 'EAVS Survey (2026)',
    role: 'source_record',
    series: { id: 'urn:test:series:eavs', edition: 2026, title: 'EAVS Survey' },
  };
  const extras = Array.from({ length: 42 }, (_, idx) => ({
    ...structuredClone(stn),
    alias: `table-${String(idx + 1).padStart(2, '0')}`,
    id: `urn:test:extra:${idx + 1}`,
    title: `Supplemental Table ${String(idx + 1).padStart(2, '0')}`,
    role: 'source_record',
  }));

  base.catalog.datasets = [eavs2024, eavs2026, ...extras];
  base.catalog.products = [];
  base.catalog.series = [
    {
      id: 'urn:test:series:eavs',
      title: 'EAVS Survey',
      members: [
        { dataset: 'eavs-2024', edition: 2024 },
        { dataset: 'eavs-2026', edition: 2026 },
      ],
    },
  ];
  const asm = base.catalog.extensions!['urn:ddk:catalog:assembly'] as any;
  for (const ds of base.catalog.datasets) {
    asm.datasetDefinitions[ds.alias] = asm.datasetDefinitions.stations;
  }

  await page.route('**/api/catalogs/watershed', (route) => route.fulfill({ json: base }));
  await page.route('**/api/read', (route) => route.abort('blockedbyclient'));
  await page.route('**/api/query', (route) => route.abort('blockedbyclient'));

  await page.goto('/workbench?catalog=watershed');
  // P1-4: Initial load opens on latest edition (2026), not older datasets[0] (2024).
  await expect(page.getByRole('heading', { name: 'EAVS Survey (2026)', exact: true })).toBeVisible();
  // P2-2: Group header shows "Showing 41 of 44" (40 visible entries = 2 folded series editions + 39 standalone tables).
  await expect(page.locator('.dataset-nav-group-count')).toHaveText('Showing 41 of 44');
});
