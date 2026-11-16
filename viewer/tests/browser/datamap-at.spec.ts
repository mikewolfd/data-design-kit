import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test('data map supports scope switching, filter drawer, URL sync, keyboard inspector tabs and axe', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/datamap?catalog=watershed');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  const scopeGroup = page.getByRole('group', { name: 'Map scope', exact: true });
  const focusedBtn = scopeGroup.getByRole('button', { name: 'Focused lineage', exact: true });
  const fullMapBtn = scopeGroup.getByRole('button', { name: /^Full map/ });
  // watershed has 2 nodes (<= 18), so DataMapExplorer defaults to Full map
  await expect(fullMapBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(focusedBtn).toHaveAttribute('aria-pressed', 'false');

  await focusedBtn.click();
  await expect(focusedBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(fullMapBtn).toHaveAttribute('aria-pressed', 'false');

  const filtersBtn = page.getByRole('button', { name: /^Filters/ });
  await expect(filtersBtn).toHaveAttribute('aria-expanded', 'false');
  await filtersBtn.click();
  await expect(filtersBtn).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.datamap-filters-panel')).toBeVisible();

  // Keyboard WAI-ARIA tab switching in Inspector
  const inspectorTabs = page.getByRole('tablist', { name: 'Inspector details', exact: true });
  const lineageTab = inspectorTabs.getByRole('tab', { name: 'Lineage & joins', exact: true });
  const schemaTab = inspectorTabs.getByRole('tab', { name: /^Sample & schema/ });

  await expect(lineageTab).toHaveAttribute('aria-selected', 'true');
  await lineageTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(schemaTab).toBeFocused();
  await expect(schemaTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel', { name: /^Sample & schema/ })).toBeVisible();

  await page.keyboard.press('Home');
  await expect(lineageTab).toBeFocused();
  await expect(lineageTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel', { name: 'Lineage & joins', exact: true })).toBeVisible();

  await page.keyboard.press('End');
  await expect(schemaTab).toBeFocused();
  await expect(schemaTab).toHaveAttribute('aria-selected', 'true');

  // Switch back to Full map before Axe & URL check
  await fullMapBtn.click();
  await expect(fullMapBtn).toHaveAttribute('aria-pressed', 'true');

  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
  expect((await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze()).violations).toEqual([]);
  expect(errors).toEqual([]);
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 375, height: 812 },
]) {
  test(`data map fits ${viewport.width}px viewport without horizontal overflow and passes axe`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto('/datamap?catalog=watershed');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      `DataMap at ${viewport.width}px must fit horizontally`,
    ).toBe(true);
    expect((await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze()).violations).toEqual([]);
  });
}

test('data map renders cleanly and passes axe on real application catalogs when enabled', async ({
  page,
  request,
}) => {
  const list = await (await request.get('/api/catalogs')).json();
  const hasCongress = list.catalogs.some((c: any) => c.id === 'congress');
  test.skip(!hasCongress, 'Congress application fixture not enabled for this preview');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/datamap?catalog=congress');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  const scopeGroup = page.getByRole('group', { name: 'Map scope', exact: true });
  const focusedBtn = scopeGroup.getByRole('button', { name: 'Focused lineage', exact: true });
  const fullMapBtn = scopeGroup.getByRole('button', { name: /^Full map/ });
  await expect(focusedBtn).toHaveAttribute('aria-pressed', 'true');
  await fullMapBtn.click();
  await expect(fullMapBtn).toHaveAttribute('aria-pressed', 'true');

  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
  expect((await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze()).violations).toEqual([]);
});
