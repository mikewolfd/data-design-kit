import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const follow =
  '/follow?catalog=watershed&dataset=observations&row=' +
  encodeURIComponent('{"station_code":"ALDER"}');
const copyLabel = 'Copy path receipt (Markdown)';

/* A page can still be asking for another table when a test has seen enough. That answer has nobody left to read it. */
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

test('main navigation wraps within the phone and keeps every visible control readable', async ({
  page,
}) => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main', exact: true });
  for (const width of [320, 390, 560, 561]) {
    await page.setViewportSize({ width, height: 820 });
    await expect(nav).toHaveCSS('flex-wrap', width <= 560 ? 'wrap' : 'nowrap');
    const items = await nav.locator(':scope > :visible').evaluateAll((elements) =>
      elements.map((el) => {
        const { left, right, top } = el.getBoundingClientRect();
        return { left, right, top, clipped: el.scrollWidth > el.clientWidth + 1 };
      }),
    );
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(items.every((item) => item.left >= 0 && item.right <= width && !item.clipped)).toBe(
      true,
    );
    if (width === 320) expect(new Set(items.map((item) => item.top)).size).toBeGreaterThan(1);
  }
});

test('a failed pane keeps its retry control at least 44 pixels tall on mobile', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.route('**/api/relationships?*', (route) =>
    route.fulfill({ status: 503, json: { error: { code: 'unavailable' } } }),
  );
  await page.goto(follow);
  const retry = page.locator('.pane-list').getByRole('button', { name: 'Try again' });
  await expect(retry).toBeVisible();
  expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
});

async function linkedRows(page: Page) {
  let pin = '';
  const pins: (string | undefined)[] = [];
  await page.route('**/api/catalogs/watershed/table?*', async (route) => {
    const response = await route.fetch();
    const source = await response.json();
    pin = source.read.catalogSha256;
    const keys = ['station_code'];
    const graph = {
      catalogSha256: pin,
      maxHops: 2,
      datasets: {
        observations: { title: 'Observations', keys },
        stations: { title: 'Stations', keys },
        basins: { title: 'Basins', keys: ['code'] },
      },
      edges: { at: 'measured at', within: 'within' },
    };
    await route.fulfill({ response, json: { ...source, keys, graph } });
  });
  await page.route('**/api/graph', async (route) => {
    const req = route.request();
    pins.push(req.headers()['x-ddk-catalog-sha256']);
    const target = req.postDataJSON().target ?? { dataset: 'basins', key: ['LOWER'] };
    const hops = [
      {
        edgeId: 'at',
        direction: 'out',
        target: { dataset: 'stations', key: ['ALDER'] },
        edgeState: {
          asserted: true,
          current: true,
          assumedOpen: false,
          privateNote: 'do not copy',
        },
      },
      {
        edgeId: 'within',
        direction: 'in',
        target,
        edgeState: { asserted: false, current: true, assumedOpen: true },
      },
    ];
    await route.fulfill({ json: { catalog: 'watershed', paths: [{ hops }] } });
  });
  await page.goto(follow);
  await expect(page.getByRole('heading', { name: 'Notable connections' })).toBeVisible();
  return { pin, pins };
}

test('notable and searched paths copy their own provenance and switch views by keyboard at 390px', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 390, height: 844 });
  const { pin, pins } = await linkedRows(page);
  const path = page.locator('.path-result');
  await expect(path.getByRole('list')).toHaveCount(1);
  await expect(path.getByRole('listitem')).toHaveCount(3);
  await path.getByRole('button', { name: 'Show as table' }).press('Enter');
  const table = path.getByRole('table', { name: /Notable connection 1/ });
  await expect(table.getByRole('row')).toHaveCount(4);
  await expect(table.getByRole('rowheader')).toHaveCount(3);
  await expect(table).toContainText('LOWER');
  await expect(table).toContainText('measured at');
  await expect(table).toContainText('assumed open');
  const toggle = path.getByRole('button', { name: 'Show as step list' });
  expect(await toggle.getAttribute('aria-controls')).toBe(
    await table.locator('..').getAttribute('id'),
  );
  await expect(path.getByRole('list')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const { violations } = await new AxeBuilder({ page }).include('.path-result').analyze();
  expect(violations.map((issue) => issue.id)).toEqual([]);
  await toggle.press('Space');
  await expect(path.getByRole('list')).toBeVisible();
  await expect(path.getByRole('table')).toHaveCount(0);
  const copy = path.getByRole('button', { name: copyLabel });
  await copy.click();
  await expect(path.getByRole('status')).toHaveText('Copied');
  const first = await page.evaluate(() => navigator.clipboard.readText());
  expect(first).toContain(pin);
  expect(first).toMatch(/1\. .*stations.*ALDER.*asserted=true.*current=true.*assumedOpen=false/);
  expect(first).toMatch(/2\. .*basins.*LOWER.*asserted=false.*current=true.*assumedOpen=true/);
  expect(first).not.toContain('do not copy');
  await page.getByText('Or enter a dataset and key directly').click();
  await page.getByRole('combobox', { name: 'Dataset', exact: true }).selectOption('basins');
  await page.getByRole('textbox', { name: 'Key (code)' }).fill('UPPER');
  await page.getByRole('button', { name: 'Find paths' }).click();
  await expect(path.getByRole('list', { name: /Path 1/ })).toContainText('UPPER');
  await copy.click();
  await expect(path.getByRole('status')).toHaveText('Copied');
  const second = await page.evaluate(() => navigator.clipboard.readText());
  expect(second).toContain('UPPER');
  expect(second).not.toContain('LOWER');
  expect(pins).toEqual([pin, pin]);
});

test('when clipboard permission is denied the reader can select the full receipt', async ({
  page,
}) => {
  await page.route('**/follow?*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), 'permissions-policy': 'clipboard-write=()' },
    });
  });
  const { pin } = await linkedRows(page);
  const path = page.locator('.path-result');
  await path.getByRole('button', { name: copyLabel }).click();
  await expect(path.getByRole('status')).toContainText('blocked copying');
  const receipt = path.getByRole('textbox', { name: 'Path receipt (Markdown)' });
  expect(await receipt.inputValue()).toContain(pin);
  await expect(receipt).toHaveAttribute('readonly', '');
  expect(await receipt.inputValue()).not.toContain('do not copy');
});
