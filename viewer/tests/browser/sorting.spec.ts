import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const observations = 'catalog=watershed&dataset=observations';

/** A table of 100 rows and more to come, or one that is all on the page, whose reader sorts as asked. */
async function table(
  page: Page,
  {
    whole,
    says,
  }: {
    whole?: boolean;
    says?: (body: Record<string, any>) => Record<string, any> | undefined;
  } = {},
) {
  const asked: Record<string, any>[] = [];
  await page.route('**/api/read', async (route) => {
    const body = route.request().postDataJSON();
    asked.push(body);
    const down = body.sort?.[0]?.direction === 'desc';
    const rows = Array.from({ length: whole ? 30 : 100 }, (_, at) => ({
      title: `Record ${at} about something`,
      state: body.filters?.[0].value ?? ['Open', 'Closed', 'Closed'][at % 3],
      paid: body.sort ? `$${(down ? 9000 - at : at).toLocaleString('en-US')}` : `$${(at * 7) % 30}`,
      parts: ['a', 'b'],
    }));
    await route.fulfill({
      json: {
        status: 'ok',
        transport: 'ddk-exact-json-v1',
        binding: {
          datasetId: body.datasetId,
          versionId: body.versionId,
          representationId: body.representationId,
        },
        columns: Object.keys(rows[0]!),
        rows,
        returned: rows.length,
        ...(whole ? { hasMore: false } : { hasMore: true, nextCursor: 'next' }),
        ...says?.(body),
      },
    });
  });
  return asked;
}
const heading = (page: Page, name: string) => page.getByRole('columnheader', { name });

test('a heading sorts the whole table, both ways and back, by mouse and keyboard', async ({
  page,
}) => {
  const asked = await table(page);
  await page.goto(`/table?${observations}`);
  const paid = heading(page, 'Paid').getByRole('button');
  await expect(heading(page, 'Paid')).not.toHaveAttribute('aria-sort');
  await paid.click();
  await expect(
    page.getByText('Sorted by paid, highest first. That covers the whole table'),
  ).toBeVisible();
  await expect(heading(page, 'Paid')).toHaveAttribute('aria-sort', 'descending');
  await expect(page.locator('tbody tr').first()).toContainText('$9,000');
  expect(asked.at(-1)!.sort).toEqual([{ column: 'paid', direction: 'desc', as: 'number' }]);
  await expect(page).toHaveURL(/sort=paid&order=highest/);

  await expect(paid).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(heading(page, 'Paid')).toHaveAttribute('aria-sort', 'ascending');
  await expect(paid).toBeFocused();
  expect(asked.at(-1)!.sort).toEqual([{ column: 'paid', direction: 'asc', as: 'number' }]);
  await page.keyboard.press('Space');
  await expect(page.getByText(/^Sorted by/)).toHaveCount(0);
  await expect(heading(page, 'Paid')).not.toHaveAttribute('aria-sort');
  await expect(page).not.toHaveURL(/sort=/);

  await heading(page, 'State').getByRole('button').click();
  await expect(page.getByText('Sorted by state, A to Z.')).toBeVisible();
  await page.getByRole('button', { name: 'Stop sorting' }).click();
  await expect(page.getByText(/^Sorted by/)).toHaveCount(0);
  /* A list has no order, so its heading offers none. */
  await expect(heading(page, 'Parts').getByRole('button')).toHaveCount(0);
});

test('a link opens in the order it names, and more rows and downloads keep it', async ({
  page,
}) => {
  const asked = await table(page);
  await page.goto(`/table?${observations}&sort=paid&order=lowest`);
  await expect(heading(page, 'Paid')).toHaveAttribute('aria-sort', 'ascending');
  await expect(page.getByText('Sorted by paid, lowest first.')).toBeVisible();
  for (let turn = 0; turn < 4; turn += 1)
    await page
      .getByRole('button', { name: /^Show \d+ more$/ })
      .last()
      .click();
  await page.getByRole('button', { name: 'Open 100 more rows' }).click();
  await expect(page.getByText('Showing the first 200 rows')).toBeVisible();
  expect(asked.at(-1)).toMatchObject({
    cursor: 'next',
    sort: [{ column: 'paid', direction: 'asc', as: 'number' }],
  });
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download these 200 rows (CSV)' }).click();
  expect((await download).suggestedFilename()).toContain('by-paid-lowest-first');
});

test('rows that are all on the page are sorted there', async ({ page }) => {
  const asked = await table(page, { whole: true });
  await page.goto(`/table?${observations}`);
  await expect(page.getByText('30 rows, which is the whole table')).toBeVisible();
  const before = asked.length;
  await heading(page, 'Paid').getByRole('button').click();
  await expect(page.locator('tbody tr').first()).toContainText('$29');
  await heading(page, 'Paid').getByRole('button').click();
  await expect(page.locator('tbody tr').nth(2)).toContainText('$2');
  expect(asked.length).toBe(before);
});

test('a sort after a bar is chosen covers every row that matches', async ({ page }) => {
  const asked = await table(page);
  await page.goto(`/table?${observations}`);
  await page
    .getByRole('group', { name: 'Filter by State' })
    .getByRole('button', { name: /Open/ })
    .click();
  await heading(page, 'Paid').getByRole('button').click();
  await expect(page.getByText('That covers every match, not only the ones opened.')).toBeVisible();
  expect(asked.at(-1)).toMatchObject({
    filters: [{ column: 'state', op: 'eq', value: 'Open' }],
    sort: [{ column: 'paid', direction: 'desc', as: 'number' }],
  });
});

test('a column too large to sort by says so and leaves the rows as they were', async ({ page }) => {
  await table(page, {
    says: (body) =>
      body.sort && {
        status: 'unknown',
        rows: [],
        error: { code: 'remote_budget', message: 'Too large.' },
      },
  });
  const says = page.getByText(/^Title holds too much to sort the whole table by\. Look up a value/);
  const first = page.getByRole('button', { name: 'Record 0 about something' });
  await page.goto(`/table?${observations}`);
  await heading(page, 'Title').getByRole('button').click();
  await expect(says).toBeVisible();
  await expect(first).toBeVisible();
  await expect(page).not.toHaveURL(/sort=/);
  /* A link that asks for it opens the rows all the same. */
  await page.goto(`/table?${observations}&sort=title&order=a-z`);
  await expect(says).toBeVisible();
  await expect(first).toBeVisible();
});

/** Turns down sorts the way the site does while it sorts another large table. */
const busy = {
  status: 503,
  json: { error: { code: 'sort_busy', message: 'Another large table is being sorted.' } },
};

test('two headings pressed quickly end in the second order, also when the first sort is still in the way', async ({
  page,
}) => {
  const asked = await table(page);
  let turnedDown = 0;
  await page.route('**/api/read', async (route) => {
    const [sort] = route.request().postDataJSON().sort ?? [];
    /* The first sort takes long, and the site goes on refusing the second for a while after the page gave it up. */
    if (sort?.column === 'paid') return;
    if (sort?.column === 'title' && turnedDown++ < 2) return route.fulfill(busy);
    return route.fallback();
  });
  await page.goto(`/table?${observations}`);
  await heading(page, 'Paid').getByRole('button').click();
  await expect(page.getByText('Sorting by paid, highest first')).toBeVisible();
  await heading(page, 'Title').getByRole('button').click();
  await expect.poll(() => turnedDown).toBeGreaterThan(0);
  await expect(page.getByText('Sorting by title, A to Z')).toBeVisible();
  await expect(page.getByText(/^Sorted by title, A to Z\./)).toBeVisible();
  await expect(heading(page, 'Title')).toHaveAttribute('aria-sort', 'ascending');
  await expect(page).toHaveURL(/sort=title/);
  expect(asked.at(-1)!.sort[0].column).toBe('title');
});

test('a sort that stays turned down says so right above the table', async ({ page }) => {
  await page.clock.install();
  await table(page);
  await page.route('**/api/read', async (route) => {
    if (!route.request().postDataJSON().sort) return route.fallback();
    await route.fulfill(busy);
  });
  await page.goto(`/table?${observations}`);
  await heading(page, 'Paid').getByRole('button').click();
  const says = page.getByText('The site is still busy sorting another large table.');
  await expect(page.getByText('Sorting by paid, highest first')).toBeVisible();
  for (let i = 0; i < 15 && !(await says.isVisible()); i++) {
    await page.clock.runFor(1000);
    await page.waitForTimeout(50);
  }
  await expect(says).toBeVisible();
  await expect(page.getByRole('button', { name: 'Record 0 about something' })).toBeVisible();
  const [message, headings] = await Promise.all([
    says.boundingBox(),
    heading(page, 'Paid').boundingBox(),
  ]);
  expect(message!.y).toBeLessThan(headings!.y);
  expect(headings!.y - message!.y).toBeLessThan(120);
});

test('headings sort by touch on a phone and stay accessible', async ({ browser, baseURL }) => {
  const context = await browser.newContext({
    baseURL: baseURL!,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  await table(page);
  await page.goto(`/table?${observations}`);
  const state = heading(page, 'State').getByRole('button');
  expect((await state.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await state.tap();
  await expect(heading(page, 'State')).toHaveAttribute('aria-sort', 'ascending');
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(0);
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(violations).toEqual([]);
  await context.close();
});
