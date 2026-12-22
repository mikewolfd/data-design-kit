/**
 * Rules in docs/standards/information-architecture.md that a tool can decide.
 * screens.spec.ts already covers I15, I16, I27 and I28, so they are not repeated here.
 */
import { expect, test, type Page } from '@playwright/test';

const observations = 'catalog=watershed&dataset=observations';
const screens = [
  '/',
  '/find?q=water',
  `/dataset?${observations}`,
  `/table?${observations}`,
  '/connections',
  `/connections?${observations}`,
  `/sources?${observations}`,
];
const main = (page: Page) => page.getByRole('main');

/** Order of elements down the page, by the rule's own words. */
async function places(page: Page, parts: Record<string, string>): Promise<string[]> {
  return page.evaluate((selectors) => {
    const found = Object.entries(selectors).map(([name, selector]) => {
      const node = document.querySelector(selector);
      if (!node) throw new Error(`The page has no ${name} (${selector})`);
      return { name, node };
    });
    return found
      .sort((a, b) =>
        a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
      )
      .map((item) => item.name);
  }, parts);
}

test('I8: each page has one heading and at most one main action', async ({ page }) => {
  for (const url of screens) {
    await page.goto(url);
    await expect(page.getByRole('heading', { level: 1 }), url).toHaveCount(1);
    expect(await main(page).locator('a.main').count(), url).toBeLessThanOrEqual(1);
  }
});

test('I9: table, connections and sources lead back to the same dataset', async ({ page }) => {
  for (const screen of ['table', 'connections', 'sources']) {
    await page.goto(`/${screen}?${observations}`);
    const back = main(page).getByRole('link', { name: 'Watershed observations' }).first();
    await back.click();
    await expect(page, screen).toHaveURL(new RegExp(`/dataset\\?${observations}`));
  }
});

test('I10: the dataset page keeps its order, with cautions before columns and use', async ({
  page,
}) => {
  await page.goto(`/dataset?${observations}`);
  const order = {
    'what it is': 'h1',
    'the picture': 'section.picture',
    cautions: '.caution',
    'what it covers': 'section[aria-label="Is it right for your work?"]',
    connections: 'section:has(.map)',
    columns: '#columns',
    'how to use it': '#use',
  };
  await expect(page.getByRole('heading', { name: 'Before you use it' })).toBeVisible();
  expect(await places(page, order)).toEqual(Object.keys(order));
});

test('I12: the main menu holds only what a newcomer needs', async ({ page }) => {
  for (const url of screens) {
    await page.goto(url);
    const menu = page.getByRole('navigation', { name: 'Main' }).getByRole('link');
    await expect(menu, url).toHaveText(['Find data', 'Connections']);
    await expect(
      page.getByRole('contentinfo').getByRole('link', { name: 'Expert tools' }),
      url,
    ).toBeVisible();
  }
});

test('I14: links between pages keep the version a reader arrived with', async ({ page }) => {
  await page.goto(`/dataset?${observations}`);
  const versions = page.getByRole('combobox', { name: 'Version' });
  // The second of four. The page opens on the first, and the last two have no rows to browse.
  const chosen = await versions.locator('option').nth(1).getAttribute('value');
  await versions.selectOption(chosen!);
  await page.getByRole('button', { name: 'Show this one' }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('version') === chosen);

  for (const [name, screen] of [
    ['Browse the rows', '/table'],
    ['See the sources', '/sources'],
    ['See every connection', '/connections'],
  ] as const) {
    const link = new URL(
      (await main(page).getByRole('link', { name, exact: true }).first().getAttribute('href'))!,
      page.url(),
    );
    expect(link.pathname).toBe(screen);
    expect(Object.fromEntries(link.searchParams), name).toMatchObject({
      catalog: 'watershed',
      dataset: 'observations',
      version: chosen,
    });
    await page.goto(link.href);
    const back = main(page).getByRole('link', { name: 'Watershed observations' }).first();
    expect(
      new URL((await back.getAttribute('href'))!, page.url()).searchParams.get('version'),
      screen,
    ).toBe(chosen);
    await page.goBack();
  }
});

test('I17 and I23: every dataset drawn as connected is a link in a labelled list, and is stated by a catalog', async ({
  page,
  request,
}) => {
  await page.goto(`/dataset?${observations}`);
  const drawing = page.locator('.map');
  await expect(drawing.locator('svg')).toHaveAttribute('aria-hidden', 'true');
  const drawn = drawing.getByRole('list', { name: 'Shares something with' }).getByRole('link');
  const names = await drawn.evaluateAll((links) =>
    links.map((link) => new URL((link as HTMLAnchorElement).href).searchParams.get('dataset')),
  );

  const { catalog } = await (await request.get('/api/catalogs/watershed')).json();
  const stated = catalog.relationships
    .map((item: Record<string, any>) => [item.source.dataset, item.target.dataset])
    .filter((ends: string[]) => ends.includes('observations'))
    .flatMap((ends: string[]) => ends.filter((end) => end && end !== 'observations'));
  expect(names.length).toBeGreaterThan(0);
  expect([...new Set(names)].sort()).toEqual([...new Set(stated)].sort());
});

test('I19: a connection is a sentence, then its columns, then how many rows match', async ({
  page,
}) => {
  await page.goto(`/connections?${observations}`);
  const connection = page.locator('.web-lines > li').first();
  await expect(connection.getByRole('heading')).toHaveText('Same station code');
  await connection.getByText('Columns to match').click();
  await expect(connection).toContainText(
    /Synthetic station register.*keeps the list.*station_code.*How many rows match has not been measured/s,
  );
});

test('I24: a dataset with no stated connection never says that nothing connects', async ({
  page,
  request,
}) => {
  const { catalogs } = await (await request.get('/api/catalogs')).json();
  test.skip(
    !catalogs.some((item: { id: string }) => item.id === 'hard-cases'),
    'the hard-cases catalog is not configured on this server',
  );
  await page.goto('/connections?catalog=hard-cases&dataset=penguins');
  await expect(main(page)).toContainText('No stated links yet');
  await expect(main(page)).toContainText('That does not mean none exists.');
});

test('I26: search finds a dataset by its title, its row, its publisher and its columns', async ({
  page,
  request,
}) => {
  const { catalogs } = await (await request.get('/api/catalogs')).json();
  const words = {
    title: 'Watershed observations',
    row: 'synthetic instrument observation',
    publisher: catalogs.find((item: { id: string }) => item.id === 'watershed').title,
    column: 'station_code',
  };
  for (const [part, word] of Object.entries(words)) {
    await page.goto(`/find?q=${encodeURIComponent(word)}`);
    await expect(
      main(page).getByRole('link', { name: 'Watershed observations' }).first(),
      `${part}: ${word}`,
    ).toBeVisible();
  }
});

test('I29: a count says what was counted', async ({ page }) => {
  await page.goto(`/table?${observations}`);
  await expect(page.getByText('14 rows, which is the whole table')).toBeVisible();
});
