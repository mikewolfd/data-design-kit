import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { readFile } from 'node:fs/promises';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.describe('Shadow-mode live R2 + SereneDB parity (opt-in)', () => {
  test.skip(
    process.env.DDK_SHADOW_PARITY !== '1',
    'Set DDK_SHADOW_PARITY=1 to run live R2 + SereneDB shadow parity browser checks.',
  );

  test('renders both live R2 shadow catalogs, reads real rows, exports page JSON, queries SereneDB, and passes WCAG 2.2 AA', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    // Confirm catalog discovery + SereneDB route through the running Viewer server
    const catalogList = await (await request.get('/api/catalogs')).json();
    expect(catalogList.catalogs.map((c: any) => c.id)).toEqual(
      expect.arrayContaining(['congressional-tech', 'spicy-regs']),
    );

    const searchRes = await request.post('/api/search', {
      data: { catalogId: 'congressional-tech', query: 'appropriations', limit: 3 },
    });
    expect(searchRes.ok()).toBe(true);
    const searchJson = await searchRes.json();
    expect(searchJson.status).toBe('succeeded');
    expect(searchJson.results.length).toBe(3);
    for (const hit of searchJson.results) {
      expect(hit.source_url).toBeUndefined();
      expect(hit.listed_on).toBeUndefined();
      if (hit.score !== undefined) {
        expect(searchJson.request?.search_fields).toBeTruthy();
      }
      if (hit.snippet?.page !== undefined) {
        expect(hit.snippet?.page_offset_column).toBeTruthy();
      }
    }
    expect(searchJson.results[0].locator?.dataset).toBe('detail');

    // Congressional Tech Overview + Data + Download + Axe
    await page.goto('/workbench?catalog=congressional-tech');
    await expect(page.locator('#catalog-choice option')).toHaveCount(2);
    await expect(page.locator('.nav-label span[aria-live="polite"]')).toHaveText('35');

    const ctReadPromise = page.waitForResponse(
      (res) => res.url().endsWith('/api/read') && res.request().method() === 'POST',
    );
    await page.goto('/workbench?catalog=congressional-tech&dataset=meetings&tab=Data');
    const ctReadRes = await ctReadPromise;
    expect(ctReadRes.ok()).toBe(true);
    const ctReadJson = await ctReadRes.json();
    expect(ctReadJson.status).toBe('ok');
    expect(ctReadJson.rows.length).toBeGreaterThan(0);
    await expect(page.locator('.data-table tbody tr').first()).toBeVisible();

    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download this page (JSON) ↓', exact: true }).click();
    const saved = JSON.parse(await readFile((await (await downloadPromise).path())!, 'utf8'));
    expect(saved.result.rows.length).toBe(ctReadJson.rows.length);

    const ctAxe = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
    expect(ctAxe.violations).toEqual([]);

    // Switch via Catalog selector to SpicyRegs + Data + Axe
    await page.locator('#catalog-choice').selectOption('spicy-regs');
    await expect(page.locator('.nav-label span[aria-live="polite"]')).toHaveText('40');

    const srReadPromise = page.waitForResponse(
      (res) => res.url().endsWith('/api/read') && res.request().method() === 'POST',
    );
    await page.goto('/workbench?catalog=spicy-regs&dataset=federal-register&tab=Data');
    const srReadRes = await srReadPromise;
    expect(srReadRes.ok()).toBe(true);
    const srReadJson = await srReadRes.json();
    expect(srReadJson.status).toBe('ok');
    expect(srReadJson.rows.length).toBeGreaterThan(0);
    await expect(page.locator('.data-table tbody tr').first()).toBeVisible();

    const srAxe = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
    expect(srAxe.violations).toEqual([]);
    expect(errors).toEqual([]);
  });
});
