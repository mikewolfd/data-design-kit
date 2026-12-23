import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { cellsOf } from './csv';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.describe('Shadow-mode live R2 + SereneDB parity (opt-in)', () => {
  test.skip(
    process.env.DDK_SHADOW_PARITY !== '1',
    'Set DDK_SHADOW_PARITY=1 to run live R2 + SereneDB shadow parity browser checks.',
  );

  test('renders both live R2 shadow catalogs, reads real rows, saves the rows as a spreadsheet, queries SereneDB, and passes WCAG 2.2 AA', async ({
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

    // Real rows of one dataset from each publisher, on the rows screen.
    for (const [catalog, dataset] of [
      ['congressional-tech', 'meetings'],
      ['spicy-regs', 'federal-register'],
    ]) {
      const reading = page.waitForResponse(
        (res) => res.url().endsWith('/api/read') && res.request().method() === 'POST',
      );
      await page.goto(`/table?catalog=${catalog}&dataset=${dataset}`);
      const read = await (await reading).json();
      expect(read.status).toBe('ok');
      expect(read.rows.length).toBeGreaterThan(0);
      await expect(page.locator('tbody tr').first()).toBeVisible();
      const download = page.waitForEvent('download');
      await page.getByRole('button', { name: /^Download th/ }).click();
      const [head, ...lines] = await cellsOf(await download);
      expect(head!.length).toBeGreaterThan(1);
      expect(lines).toHaveLength(read.rows.length);
      expect((await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze()).violations).toEqual([]);
    }
    expect(errors).toEqual([]);
  });
});
