import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { cellsOf } from './csv';

const observations = 'catalog=watershed&dataset=observations';
const pages = [
  ['home', '/'],
  ['search', '/find?q=water'],
  ['no match', '/find?q=zebra+crossings'],
  ['dataset', `/dataset?${observations}`],
  ['table', `/table?${observations}`],
  ['connections', '/connections'],
  ['one connection', `/connections?${observations}`],
  ['sources', `/sources?${observations}`],
  ['every question', '/ask'],
  ['one question', `/ask?${observations}&with.minimum_concentration=0.5`],
  ['a typed question', '/ask?ask=Which+stations+have+observations'],
  ['a typed question about one dataset', `/ask?${observations}&ask=highest+concentration`],
  ['versions compared', `/changes?${observations}`],
  [
    'a followed row',
    `/follow?${observations}&row=${encodeURIComponent('{"station_code":"ALDER"}')}`,
  ],
  ['how it works', '/how-it-works'],
  ['add your data', '/add-data'],
  ['not here', '/dataset?catalog=watershed&dataset=nothing'],
  ['no such page', '/nowhere'],
] as const;
const rules = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

for (const [name, url] of pages)
  test(`${name} is accessible in light and dark and never scrolls sideways`, async ({
    browser,
    baseURL,
  }) => {
    for (const [width, colorScheme] of [
      [1440, 'light'],
      [1440, 'dark'],
      [390, 'dark'],
      [320, 'light'],
    ] as const) {
      const context = await browser.newContext({
        baseURL: baseURL!,
        viewport: { width, height: 900 },
        colorScheme,
        reducedMotion: 'reduce',
      });
      await followDevice(context);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(url);
      await page.waitForLoadState('networkidle');
      expect(errors).toEqual([]);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
        `sideways at ${width}`,
      ).toBeLessThanOrEqual(0);
      const { violations } = await new AxeBuilder({ page }).withTags(rules).analyze();
      expect(
        violations.map((item) => `${width} ${colorScheme} ${item.id}: ${item.nodes[0]?.html}`),
      ).toEqual([]);
      await context.close();
    }
  });

/** Pages open light, so a test of dark first asks for the device's setting. */
const followDevice = (context: BrowserContext) =>
  context.addInitScript(() => localStorage.setItem('ddk-mode', 'auto'));
const h1 = (page: Page) => page.getByRole('heading', { level: 1 });

test('nothing found and not finished never look alike', async ({ page }) => {
  await page.goto('/find?q=zebra+crossings');
  await expect(h1(page)).toHaveText('No dataset matches “zebra crossings”');
  await expect(page.getByRole('button', { name: /again/ })).toHaveCount(0);

  let down = true;
  await page.route('**/api/catalogs/watershed/entries', (route) =>
    down ? route.fulfill({ status: 500, body: '{}' }) : route.continue(),
  );
  await page.goto('/find?q=zebra+crossings');
  await expect(h1(page)).toHaveText('We couldn’t finish looking for “zebra crossings”');
  await expect(page.getByText('No dataset matches')).toHaveCount(0);
  down = false;
  await page.getByRole('button', { name: 'Try Watershed observatory again' }).click();
  await expect(h1(page)).toHaveText('No dataset matches “zebra crossings”');
});

test('search starts from home, and Back returns to the last search', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('searchbox', { name: 'Find data' }).fill('watershed');
  await page.getByRole('button', { name: 'Find a table' }).click();
  await expect(page).toHaveURL(/\/find\?q=watershed/);
  await expect(h1(page)).toContainText('for “watershed”');
  await page.getByRole('searchbox', { name: 'Find data' }).fill('grants');
  await page.keyboard.press('Enter');
  await expect(h1(page)).toContainText('for “grants”');
  await page.goBack();
  await expect(h1(page)).toContainText('for “watershed”');
  await page.getByRole('link', { name: 'Watershed observations' }).click();
  await expect(h1(page)).toHaveText('Watershed observations');
});

test('the front page says who its publishers are, and shows the three-table answer only with its tables', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Who are they?' }).click();
  await expect(page.getByRole('heading', { name: 'Who publishes here' })).toBeInViewport();
  /* These catalogs have none of the tables that the worked example needs. */
  await expect(page.getByText('Three tables, read in')).toHaveCount(0);
});

test('publisher tags take the typed words along, and filter the search in place', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('searchbox', { name: 'Find data' }).fill('watershed');
  await page
    .getByRole('list', { name: 'Or see one publisher’s tables' })
    .getByRole('link', { name: 'Public-service grants' })
    .click();
  await expect(page).toHaveURL(/\/find\?catalog=grants&q=watershed/);
  await expect(h1(page)).toHaveText('No dataset from Public-service grants matches “watershed”');
  const tags = page.getByRole('group', { name: 'Whose tables to show' });
  await expect(tags.getByRole('button', { name: /^Public-service grants/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await tags.getByRole('button', { name: /^Watershed observatory [1-9]/ }).click();
  await expect(page).toHaveURL(/catalog=watershed/);
  await expect(h1(page)).toContainText('for “watershed” from Watershed observatory');
  await tags.getByRole('button', { name: 'All publishers' }).click();
  await expect(page).not.toHaveURL(/catalog=/);
  await page.goBack();
  await expect(h1(page)).toContainText('from Watershed observatory');
});

test('the chart, its words and the rows under it follow one choice', async ({ page }) => {
  await page.goto(`/dataset?${observations}`);
  const chart = page.getByRole('slider', { name: 'Choose a row, least to most' });
  await chart.focus();
  const before = await chart.getAttribute('aria-valuetext');
  await page.keyboard.press('ArrowRight');
  await expect(chart).not.toHaveAttribute('aria-valuetext', before!);
  await expect(page.locator('tr[aria-current]')).toHaveCount(1);
  await expect(
    page.getByText('Example data. These rows are made up to show how the site works.', {
      exact: true,
    }),
  ).toBeVisible();
  await page.locator('.front-side').getByRole('link', { name: 'Browse the rows' }).click();
  await expect(page).toHaveURL(/\/table\?/);
});

/* Real tables are larger than the fixtures, so these rows stand in for one. Nothing here reaches a page a reader sees. */
async function largeTable(page: Page, asked: Record<string, any>[] = []) {
  await page.route('**/api/read', async (route) => {
    const body = route.request().postDataJSON();
    asked.push(body);
    const start = body.cursor ? 100 : 0;
    const whole = body.filters?.length;
    const rows = Array.from({ length: whole ? 3 : body.limit }, (_, at) => ({
      title: `Record ${start + at} about something`,
      /* Asked for newest first, each row is a day older than the one before it. */
      day: body.sort
        ? new Date(Date.UTC(2026, 8, 4) - (start + at) * 86_400_000).toISOString().slice(0, 10)
        : `2026-0${(at % 9) + 1}-04`,
      state: whole ? body.filters[0].value : ['Open', 'Closed', 'Closed'][at % 3],
      amount: { $number: `${start + at}.10` },
      ...Object.fromEntries(Array.from({ length: 500 }, (_, extra) => [`extra_${extra}`, 'x'])),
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
        ...(whole ? {} : { total: 5000 }),
        ...(!whole && !body.cursor ? { nextCursor: 'next' } : {}),
      },
    });
  });
}

/* The example tables have no date, so this catalog lists one, as text, as many real ones do. */
async function listsDay(page: Page) {
  await page.route('**/table?**', async (route) => {
    const response = await route.fetch();
    const listed = await response.text();
    const body = listed.replace(
      '&quot;name&quot;:[0,&quot;note&quot;],&quot;label&quot;:[0,&quot;Record note&quot;]',
      '&quot;name&quot;:[0,&quot;day&quot;],&quot;label&quot;:[0,&quot;Day&quot;]',
    );
    expect(body).not.toBe(listed);
    await route.fulfill({ response, body });
  });
}

test('filters say how many rows were looked at, and the whole table can be asked', async ({
  page,
}) => {
  const asked: Record<string, any>[] = [];
  await largeTable(page, asked);
  await page.goto(`/table?${observations}`);
  await expect(page.getByText('Showing the first 100 rows')).toBeVisible();
  await page
    .getByRole('group', { name: 'Filter by State' })
    .getByRole('button', { name: /Open/ })
    .click();
  await expect(page.getByText('34 rows in the first 100 rows')).toBeVisible();
  await page.getByRole('button', { name: 'Look through the whole table' }).click();
  await expect(page.getByText('Where State is Open')).toBeVisible();
  expect(asked.at(-1)!.filters).toEqual([{ column: 'state', op: 'eq', value: 'Open' }]);
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.getByText('Showing the first 100 rows')).toBeVisible();
});

test('each heading holds a chart of its column, and the headings stay while the rows scroll', async ({
  page,
}) => {
  await largeTable(page);
  await page.goto(`/table?${observations}`);
  const sheet = page.getByRole('region', { name: 'Rows, scrolls sideways' });
  await expect(sheet.getByRole('row')).toHaveCount(102);
  await expect(sheet.locator('thead .shapes td')).toHaveCount(40);
  await sheet.evaluate((box) => box.scrollTo(0, box.scrollHeight));
  await expect(sheet.getByRole('columnheader').first()).toBeInViewport();
  const state = page.getByRole('group', { name: 'Filter by State' });
  await state.getByRole('button', { name: /Open/ }).click();
  await expect(page.getByText('34 rows in the first 100 rows')).toBeVisible();
  await expect(state.getByRole('button', { name: /Open/ })).toHaveAttribute('aria-pressed', 'true');
});

test('a phone keeps the charts in the headings, and names the ones in use', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await largeTable(page);
  await page.goto(`/table?${observations}`);
  const state = page.getByRole('group', { name: 'Filter by State' });
  const find = page.getByRole('form', { name: 'Look up one value' });
  await expect(find).toBeHidden();
  await expect(page.locator('tbody tr').first()).toBeInViewport();
  await state.getByRole('button', { name: /Open/ }).click();
  await expect(page.getByText('Only where State is Open')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Clear filters' })).toBeVisible();
  /* A link that looks up a value says so above the rows, with the look-up line still away. */
  await page.goto(`/table?${observations}&find=state&is=Open`);
  await expect(page.getByText('Where State is exactly “Open”')).toBeVisible();
  await expect(find).toBeHidden();
  await page.getByRole('button', { name: 'Look up a value' }).click();
  await expect(find).toBeVisible();
});

test('a chart fits beside the first column on a phone, with bars made for a finger', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await largeTable(page);
  await page.goto(`/table?${observations}`);
  const chart = page.getByRole('group', { name: 'Filter by Day' });
  const sheet = (await page.getByRole('region', { name: 'Rows, scrolls sideways' }).boundingBox())!;
  const bars = chart.getByRole('button');
  const last = (await bars.last().boundingBox())!;
  expect(last.x + last.width).toBeLessThanOrEqual(sheet.x + sheet.width);
  expect(last.width).toBeGreaterThanOrEqual(26);
  expect(last.height).toBeGreaterThanOrEqual(44);
  /* A range can't be asked of the whole table, and the page says how far it reaches. */
  await bars.last().click();
  await expect(page.getByText('That covers only the rows opened here')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Look through the whole table' })).toBeHidden();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page
    .getByRole('group', { name: 'Filter by State' })
    .getByRole('button', { name: /Open/ })
    .click();
  await expect(page.getByRole('button', { name: 'Look through the whole table' })).toBeVisible();
  await expect(page.getByText('That covers only the rows opened here')).toBeHidden();
});

test('a table of three rows has no charts, and its long codes are one press away', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await answers(page, () => ({
    columns: ['title', 'note', 'checksum'],
    rows: [1, 2, 3].map((at) => ({
      title: `Record ${at}`,
      note: `Seen on site ${at}`,
      checksum: `${at}b`.repeat(32),
    })),
    returned: 3,
    end: 'whole',
  }));
  await page.goto(`/table?${observations}`);
  await expect(page.getByRole('cell', { name: 'Seen on site 1' })).toBeVisible();
  await expect(page.locator('.shapes')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Look up a value' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Show the long codes' })).toBeVisible();
});

test('a table opens newest first, says so, and can go back to the order of its file', async ({
  page,
}) => {
  await listsDay(page);
  const asked: Record<string, any>[] = [];
  await largeTable(page, asked);
  await page.goto(`/table?${observations}`);
  await expect(page.getByText(/^Newest first, by day\.$/i)).toBeVisible();
  expect(asked.map(({ sort }) => sort)).toContainEqual([
    { column: 'day', direction: 'desc', as: 'date' },
  ]);
  /* More rows come from the same question. */
  await page.getByRole('button', { name: 'Open 100 more rows' }).click();
  await page.getByRole('button', { name: 'Show the file’s own order' }).click();
  await expect(page.getByText('Showing the first 100 rows')).toBeVisible();
  await expect(page.getByText('Not sorted by date.')).toBeVisible();
  expect(asked.at(-1)!.sort).toBeUndefined();
  await page.getByRole('button', { name: 'Show the newest first' }).click();
  await expect(page.getByText('Showing the newest 100 rows')).toBeVisible();

  /* A place in the list means a row only in the order the link was made in. */
  await page.goto(`/table?${observations}&row=2`);
  await expect(page.getByText('Showing the first 100 rows')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Record 2 about something' })).toBeVisible();
  await page.goto(`/table?${observations}&row=2&newest=day`);
  await expect(page.getByText('Showing the newest 100 rows')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Record 2 about something' })).toBeVisible();
  await page.goto(`/table?${observations}&row=2&newest=another`);
  await expect(page.getByText('Showing the newest 100 rows')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Record 2 about something' })).toHaveCount(0);
});

test('a search opens its newest matches first and says so', async ({ page }) => {
  const asked: Record<string, any>[] = [];
  await largeTable(page, asked);
  await page.goto(`/table?${observations}&find=state&is=Open`);
  await expect(page.getByText('Where State is exactly “Open”')).toBeVisible();
  await expect(page.getByText(/^Newest first, by day\.$/i)).toBeVisible();
  expect(asked.at(-1)).toMatchObject({
    filters: [{ column: 'state', op: 'eq', value: 'Open' }],
    sort: [{ column: 'day', direction: 'desc', as: 'date' }],
  });
});

test('a search whose newest matches can’t be put first says so and names the heading to press', async ({
  page,
}) => {
  await largeTable(page);
  await page.route('**/api/read', async (route) => {
    if (!route.request().postDataJSON().sort) return route.fallback();
    await route.fulfill({
      status: 409,
      json: { error: { code: 'remote_budget', message: 'Range request limit reached.' } },
    });
  });
  await page.goto(`/table?${observations}&find=state&is=Open`);
  await expect(
    page.getByText(/^We couldn’t put the newest first, .* Press “Day” to try again\.$/),
  ).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Day' }).getByRole('button')).toBeVisible();
});

test('a date that only the rows reveal is offered, and sorted by when someone asks', async ({
  page,
}) => {
  const asked: Record<string, any>[] = [];
  await largeTable(page, asked);
  await page.goto(`/table?${observations}`);
  await expect(page.getByText('Showing the first 100 rows')).toBeVisible();
  expect(asked.some(({ sort }) => sort)).toBe(false);
  await page.getByRole('button', { name: 'Show the newest first' }).click();
  await expect(page.getByText(/^Newest first, by day\.$/i)).toBeVisible();
  expect(asked.at(-1)!.sort).toEqual([{ column: 'day', direction: 'desc', as: 'date' }]);
});

test('a row opens with every exact value, and 500 columns stay out of the way until asked for', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await largeTable(page);
  await page.goto(`/table?${observations}`);
  await expect(page.getByRole('columnheader')).toHaveCount(40);
  const opener = page.getByRole('button', { name: 'Choose columns' });
  await opener.click();
  const field = page.getByRole('searchbox', { name: 'Find a column' });
  await expect(field).toBeFocused();
  await field.fill('extra 499');
  await page.getByRole('checkbox', { name: 'Extra 499' }).check();
  await expect(page.getByRole('columnheader')).toHaveCount(41);
  /* It lands beside the row's name, where it can be seen to arrive. */
  await expect(page.getByRole('columnheader').nth(1)).toContainText('Extra 499');
  /* Taking a column out from its heading leaves the keyboard on the next heading. */
  await page.getByRole('button', { name: 'Remove Extra 499' }).press('Enter');
  await expect(page.getByRole('columnheader')).toHaveCount(40);
  await expect(page.getByRole('columnheader').nth(1).getByRole('button')).toBeFocused();
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(opener).toBeFocused();
  await page.getByRole('button', { name: 'Record 1 about something' }).click();
  const row = page.getByRole('region', { name: 'Record 1 about something' });
  await expect(row).toBeFocused();
  await expect(row.getByText('1.10', { exact: true })).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(0);
  await row.getByRole('button', { name: 'Close this row' }).click();
  await expect(page.getByRole('button', { name: 'Record 1 about something' })).toBeFocused();
});

/** Tells the page that the example table has these text columns too, so it opens with only some of them. */
async function alsoLists(page: Page, names: string[]) {
  await page.route('**/table?**', async (route) => {
    const response = await route.fetch();
    const more = names.map(
      (name) =>
        `[0,{"name":[0,"${name}"],"label":[0,"${name === 'title' ? 'Title' : name}"],"type":[0,"string"]}],`,
    );
    const body = (await response.text()).replace(
      '&quot;known&quot;:[1,[',
      (start) => start + more.join('').replaceAll('"', '&quot;'),
    );
    await route.fulfill({ response, body });
  });
}

test('a column whose read runs out can be chosen again, and is not called too large', async ({
  page,
}) => {
  const names = ['title', ...Array.from({ length: 80 }, (_, at) => `part_${at}_code`)];
  await alsoLists(page, names);
  let wanted: string | undefined;
  let code: string | undefined = 'remote_budget';
  await answers(page, (body) => {
    const columns: string[] = body.columns ?? names;
    if (code && wanted && columns.includes(wanted))
      return {
        status: 'unknown',
        columns: [],
        rows: [],
        returned: 0,
        error: { code, message: '' },
      };
    const rows = Array.from({ length: body.limit }, (_, at) =>
      Object.fromEntries(columns.map((name) => [name, `${name} ${at}`])),
    );
    return { columns, rows, returned: rows.length, continuation: 'more', hasMore: true };
  });
  const headings = page.getByRole('columnheader');
  await page.goto(`/table?${observations}`);
  await expect(headings.first()).toHaveText('Title');
  const before = await headings.allTextContents();
  wanted = names.slice(1).find((name) => !before.includes(name))!;
  await page.getByRole('button', { name: 'Choose columns' }).click();
  await page.getByRole('searchbox', { name: 'Find a column' }).fill(wanted);
  const box = page.getByRole('checkbox', { name: wanted });
  await box.click();
  await expect(page.getByText(`${wanted} didn’t open.`)).toBeVisible();
  await expect(page.getByText('too large to show here')).toHaveCount(0);
  await expect(box).not.toBeChecked();
  /* The same choice works once the reader answers. */
  code = undefined;
  await box.click();
  await expect(headings).toHaveCount(before.length + 1);
  await expect(headings.nth(1)).toContainText(wanted);
});

test('a lookup in a very wide table keeps the columns the page opened with', async ({ page }) => {
  const extra = Array.from({ length: 80 }, (_, at) => `part_${at}_code`);
  await alsoLists(page, [...extra, 'title', 'paid']);
  const asked: Record<string, any>[] = [];
  await answers(page, (body) => {
    asked.push(body);
    const names: string[] = body.columns ?? [...extra, 'title', 'paid'];
    const size = body.filters ? 1 : body.limit;
    return {
      columns: names,
      rows: Array.from({ length: size }, (_, at) =>
        Object.fromEntries(
          names.map((name) => [
            name,
            name === 'title'
              ? `Payment ${at}`
              : name === 'paid'
                ? `${at},100`
                : `A long word ${name}`,
          ]),
        ),
      ),
      returned: size,
      ...(body.filters
        ? { total: 1, continuation: 'complete' }
        : { continuation: 'more', hasMore: true, nextCursor: 'next' }),
    };
  });
  const headings = page.getByRole('columnheader');
  await page.goto(`/table?${observations}`);
  await expect(headings.first()).toHaveText('Title');
  const before = await headings.allTextContents();
  const searched = extra.find((name) => !before.includes(name))!;
  const count = asked.length;
  await page.getByRole('button', { name: 'Look up a value' }).click();
  const find = page.getByRole('form', { name: 'Look up one value' });
  await find.getByRole('combobox', { name: 'Find rows where' }).selectOption(searched);
  await find.getByRole('textbox').fill('something');
  await find.getByRole('button', { name: 'Find these rows' }).click();
  await expect(page.getByText(/^Where .* is exactly “something”/)).toBeVisible();
  /* One question, the same columns, and the one that was searched beside the row's name. */
  await expect(headings).toHaveText([before[0]!, searched, ...before.slice(1)]);
  expect(asked.slice(count).map((body) => Boolean(body.filters))).toEqual([true]);
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.getByText('Showing the first 100 rows')).toBeVisible();
  expect(asked).toHaveLength(count + 2);
  await expect(headings.first()).toHaveText('Title');
  /* A link that opens on the lookup asks the table itself which columns matter, never the few matches. */
  asked.length = 0;
  await page.goto(`/table?${observations}&find=${searched}&is=something`);
  await expect(headings.nth(1)).toHaveText(searched);
  await expect(headings.first()).toHaveText('Title');
  expect(asked.filter((body) => body.filters)).toHaveLength(1);
});

test('taking out the last column leaves the keyboard on the search for another', async ({
  page,
}) => {
  await page.goto(`/table?${observations}`);
  await page.getByRole('button', { name: 'Choose columns' }).click();
  const out = page.getByRole('columnheader').getByRole('button', { name: /^Remove / });
  for (let left = await out.count(); left > 0; left -= 1) {
    await out.first().press('Enter');
    await expect(out).toHaveCount(left - 1);
  }
  await expect(page.getByText('No columns chosen.')).toBeVisible();
  await expect(page.getByRole('searchbox', { name: 'Find a column' })).toBeFocused();
});

test('rows that fail to open are never shown as an empty table', async ({ page }) => {
  let down = true;
  await page.route('**/api/read', (route) =>
    down
      ? route.fulfill({ status: 503, json: { error: { code: 'server_busy', message: 'busy' } } })
      : route.continue(),
  );
  await page.goto(`/table?${observations}`);
  await expect(page.getByRole('alert').getByRole('heading')).toHaveText('The rows didn’t open');
  await expect(page.getByText('has no rows')).toHaveCount(0);
  down = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Showing all 14 rows')).toBeVisible();
});

/** Answers every read the way a reader might, with a hundred rows unless told otherwise. */
async function answers(page: Page, said: (body: Record<string, any>) => Record<string, any>) {
  await page.route('**/api/read', async (route) => {
    const body = route.request().postDataJSON();
    const rows = Array.from({ length: 100 }, (_, at) => ({
      title: `Record ${at} about something`,
      state: ['Open', 'Closed', 'Closed'][at % 3],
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
        columns: ['title', 'state'],
        rows,
        returned: 100,
        ...said(body),
      },
    });
  });
}

test('an end the source did not state is never called the whole table', async ({ page }) => {
  await answers(page, (body) =>
    body.cursor || body.filters
      ? { continuation: 'unknown', ...(body.filters ? { rows: [], returned: 0 } : {}) }
      : { continuation: 'more', hasMore: true, nextCursor: 'next' },
  );
  await page.goto(`/table?${observations}`);
  await page.getByRole('button', { name: 'Open 100 more rows' }).click();
  await expect(page.getByText('Showing the first 200 rows')).toBeVisible();
  await expect(page.getByText('We couldn’t tell whether there are more rows')).toBeVisible();
  await expect(page.getByText('Showing all')).toHaveCount(0);

  const states = page.getByRole('group', { name: 'Filter by State' });
  await states.getByRole('button', { name: /Open/ }).click();
  await page.getByRole('button', { name: 'Look through the whole table' }).click();
  await expect(
    page.getByRole('heading', { name: 'We couldn’t finish looking through the table' }),
  ).toBeVisible();
  await expect(page.getByText('No row in the whole table matches')).toHaveCount(0);
});

test('matches found before the time ran out are shown, and never called all of them', async ({
  page,
}) => {
  await answers(page, (body) =>
    body.filters
      ? {
          outcome: 'incomplete',
          continuation: 'unknown',
          rows: [{ title: 'Record 3 about something', state: 'Open' }],
          returned: 1,
        }
      : { continuation: 'more', hasMore: true, nextCursor: 'next' },
  );
  await page.goto(`/table?${observations}`);
  const states = page.getByRole('group', { name: 'Filter by State' });
  await states.getByRole('button', { name: /Open/ }).click();
  await page.getByRole('button', { name: 'Look through the whole table' }).click();
  await expect(page.getByText('1 match found so far')).toBeVisible();
  await expect(page.getByText('so there may be more matches')).toBeVisible();
  await expect(page.getByText('We couldn’t tell whether')).toHaveCount(0);
  await expect(page.getByText('No row in the whole table matches')).toHaveCount(0);
});

test('an unclear answer is not shown as no match, and there is a way back', async ({ page }) => {
  await answers(page, (body) =>
    body.filters
      ? { outcome: 'ambiguous', rows: [], returned: 0, total: 2, continuation: 'complete' }
      : { continuation: 'more', hasMore: true, nextCursor: 'next' },
  );
  await page.goto(`/table?${observations}`);
  const states = page.getByRole('group', { name: 'Filter by State' });
  await states.getByRole('button', { name: /Open/ }).click();
  await page.getByRole('button', { name: 'Look through the whole table' }).click();
  await expect(page.getByRole('alert').getByRole('heading')).toHaveText(
    'We couldn’t finish looking',
  );
  await expect(page.getByText('No row in the whole table matches')).toHaveCount(0);
  await page.getByRole('button', { name: 'Go back to the first rows' }).click();
  await expect(page.getByText('Showing the first 100 rows')).toBeVisible();
});

test('one row leads to its match in another dataset', async ({ page }) => {
  await page.goto(`/table?${observations}`);
  await page.locator('tbody').getByRole('button', { name: 'ALDER' }).first().click();
  await page.getByRole('button', { name: 'Synthetic station register' }).click();
  await expect(page.getByText('1 matching row')).toBeVisible();
});

test('old links open the screen that took their place, and lost versions are said out loud', async ({
  page,
}) => {
  await page.goto(`/?${observations}&tab=Data`);
  await expect(page).toHaveURL(/\/table\?catalog=watershed&dataset=observations/);
  for (const [from, to] of [
    ['/?catalog=watershed&tab=Query', '/ask?catalog=watershed'],
    ['/workbench', '/find'],
    [`/workbench?${observations}&tab=Compare`, `/changes?${observations}`],
    [`/workbench?${observations}&tab=Evidence`, `/sources?${observations}`],
    [`/datamap?${observations}`, `/connections?${observations}`],
    ['/ontology', '/connections'],
  ]) {
    const response = await page.goto(from!);
    expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(to);
    expect(response!.status()).toBe(200);
  }
  await page.goto(`/dataset?${observations}&version=gone`);
  await expect(page.getByText('The version in your link is not listed here.')).toBeVisible();
  await page.goto(`/dataset?${observations}&snapshot=older`);
  await expect(page.getByText('The catalog has changed since this link was made.')).toBeVisible();
  expect((await page.goto('/dataset?catalog=nowhere&dataset=x'))!.status()).toBe(404);
  expect((await page.goto('/nowhere'))!.status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'There is no page at this address',
  );
  await expect(page.getByRole('searchbox')).toBeVisible();
});

test('pages open light even on a dark device, and a reader’s choice holds on every screen', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  const ground = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await expect(page.getByRole('radio', { name: 'Light' })).toBeChecked();
  expect(await ground()).toBe('rgb(255, 255, 255)');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.getByRole('radio', { name: 'Dark' }).check();
  const dark = await ground();
  await page.goto(`/sources?${observations}`);
  expect(await ground()).toBe(dark);
  await page.getByRole('radio', { name: 'Match my device' }).check();
  await page.goto('/');
  expect(await ground()).toBe('rgb(255, 255, 255)');
  await page.emulateMedia({ colorScheme: 'dark' });
  expect(await ground()).toBe(dark);
});

test('every page names the product and who makes it', async ({ page }) => {
  await page.goto('/connections');
  await expect(page).toHaveTitle(/ · DDK Data Warehouse$/);
  await expect(
    page.getByRole('banner').getByRole('link', { name: 'DDK Data Warehouse' }),
  ).toBeVisible();
  await expect(page.getByRole('contentinfo')).toContainText('DDK Data Warehouse by');
  const maker = page.getByRole('contentinfo').getByRole('link', { name: 'TealWolf Consulting' });
  await expect(maker).toHaveAttribute('href', 'https://tealwolf.consulting');
  expect(
    await maker.locator('img').evaluate((logo: HTMLImageElement) => logo.naturalWidth),
  ).toBeGreaterThan(0);
});

test('unchecked is never called passed', async ({ page }) => {
  await page.goto(`/sources?${observations}`);
  await expect(page.locator('#checks')).toContainText(
    'One check is listed, but its result isn’t known',
  );
  await expect(page.locator('#checks')).toContainText('Result not known');
});

for (const name of ['covid19', 'ncei-0086075', 'ncei-0315508', 'core-eia860-scd-generators'])
  test(`awkward real metadata stays readable: ${name}`, async ({ browser, baseURL, request }) => {
    const { catalogs } = await (await request.get('/api/catalogs')).json();
    test.skip(
      !catalogs.some((item: { id: string }) => item.id === 'hard-cases'),
      'the hard-cases catalog is not configured on this server',
    );
    for (const [width, colorScheme] of [
      [1440, 'light'],
      [390, 'dark'],
      [320, 'light'],
    ] as const) {
      const context = await browser.newContext({
        baseURL: baseURL!,
        viewport: { width, height: 900 },
        colorScheme,
      });
      await followDevice(context);
      const page = await context.newPage();
      for (const screen of ['dataset', 'table', 'connections', 'sources']) {
        await page.goto(`/${screen}?catalog=hard-cases&dataset=${name}`);
        await expect(h1(page)).toBeVisible();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
          `${screen} ${width}`,
        ).toBeLessThanOrEqual(0);
        const { violations } = await new AxeBuilder({ page }).withTags(rules).analyze();
        expect(
          violations.map((item) => `${screen} ${width} ${item.id}: ${item.nodes[0]?.html}`),
        ).toEqual([]);
      }
      await context.close();
    }
  });

test('a column too large to show is left out by name, and the other columns open', async ({
  page,
}) => {
  let large: string | undefined;
  await page.route('**/api/read', async (route) => {
    const body = route.request().postDataJSON();
    const columns: string[] | undefined = body.columns;
    large ??= columns?.[0];
    if (!columns || columns.includes(large!))
      return route.fulfill({
        status: 413,
        json: { error: { code: 'result_budget', message: 'too large' } },
      });
    const rows = Array.from({ length: Math.min(body.limit, 12) }, (_, at) =>
      Object.fromEntries(columns.map((name) => [name, `${name} ${at}`])),
    );
    await route.fulfill({
      json: {
        status: 'ok',
        transport: 'ddk-exact-json-v1',
        columns,
        rows,
        returned: rows.length,
        total: 12,
        continuation: body.limit < 12 ? 'more' : 'complete',
      },
    });
  });
  await page.goto(`/table?${observations}`);
  await expect(page.getByText('Showing all 12 rows')).toBeVisible();
  await expect(
    page.getByText('is left out because its values are too large to show here'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
});

test('a column called constructor hides no rows, and one long list is folded', async ({ page }) => {
  await answers(page, () => ({
    columns: ['title', 'constructor', 'day', 'parts'],
    rows: Array.from({ length: 30 }, (_, at) => ({
      title: `Record ${at} about something`,
      constructor: ['a', 'b'][at % 2],
      day: { type: 'date', days: { $number: String(20000 + at) } },
      parts: Array.from({ length: 380 }, (_, part) => `part ${part}`),
    })),
    returned: 30,
    total: 30,
  }));
  await page.goto(`/table?${observations}`);
  await expect(page.getByText('Showing all 30 rows')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Oct 4, 2024' })).toBeVisible();
  await page.getByRole('button', { name: 'Record 0 about something' }).click();
  const row = page.getByRole('region', { name: 'Record 0 about something' });
  await expect(row.getByText('2024-10-04')).toBeVisible();
  await expect(row.getByText('part 379')).toHaveCount(0);
  await row.getByRole('button', { name: 'Show all 380' }).click();
  await expect(row.getByText('part 379')).toBeVisible();
});

test('a question is answered first, and its SQL and link stay with it', async ({ page }) => {
  await page.goto(`/ask?${observations}`);
  const show = page.getByRole('button', { name: 'Show the answer' });
  await expect(show).toBeDisabled();
  await page.getByRole('textbox', { name: /Minimum concentration/ }).fill('0.5');
  await show.click();
  await expect(page.getByRole('region', { name: 'Answer', exact: true })).toContainText(
    /\d+ rows?/,
  );
  await expect(page.getByRole('region', { name: 'SQL for this question' })).toContainText(
    'concentration >= 0.5',
  );
  await expect(page).toHaveURL(/with\.minimum_concentration=0\.5/);
  await page.reload();
  await expect(page.getByRole('textbox', { name: /Minimum concentration/ })).toHaveValue('0.5');
  await expect(page.getByRole('region', { name: 'Answer', exact: true })).toContainText(
    /\d+ rows?/,
  );
});

test('a typed question leads to ready ones, tables and a prompt that ends with it', async ({
  page,
}) => {
  const typed = 'Which observations have a high concentration?';
  await page.goto('/ask');
  await page.getByRole('textbox', { name: /Your question/ }).fill(typed);
  await page.getByRole('button', { name: 'See how to answer it' }).click();
  await expect(page.getByRole('textbox', { name: /Your question/ })).toHaveValue(typed);
  await expect(page.getByRole('main')).toContainText('Tables that share your words');
  await page.getByRole('button', { name: 'Copy a prompt with this question' }).click();
  const prompt = page.getByRole('dialog', { name: 'Explore with AI' });
  await expect(prompt.getByLabel('Prompt to copy')).toContainText(`My question: ${typed}`);
  await prompt.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('link', { name: 'Find measurements at or above a concentration' }).click();
  await expect(h1(page)).toHaveText('Find measurements at or above a concentration');
  await page.goto('/ask?ask=zebra+crossings');
  await expect(page.getByRole('main')).toContainText('The rows weren’t searched');
});

test('a link that names a row by its key opens that row, and says when it is gone', async ({
  page,
}) => {
  const link = (id: string) => `/table?${observations}&row=${encodeURIComponent(`{"id":${id}}`)}`;
  await page.goto(link('9007199254741001'));
  const row = page.getByRole('region', { name: 'ALDER' });
  await expect(row).toContainText('9007199254741001');
  await expect(row).toContainText('1.100000000000000001');
  await page.goto(link('5'));
  await expect(page.getByRole('main')).toContainText('No row in the whole table matches');
  await expect(page.getByRole('main')).toContainText('since the link was made');
  await page.getByRole('button', { name: 'Clear filters' }).first().click();
  await expect(page.getByRole('main')).toContainText('Showing all 14 rows');
  await expect(page).not.toHaveURL(/row=/);
});

test('a question that got no answer is never shown as one with no rows', async ({ page }) => {
  let status = 503;
  const rows: unknown[] = [];
  await page.route('**/api/query', (route) =>
    status === 200
      ? route.fulfill({
          json: { status: 'ok', transport: 'ddk-exact-json-v1', columns: ['a'], rows, returned: 0 },
        })
      : route.fulfill({ status, json: { error: { code: 'server_busy', message: 'busy' } } }),
  );
  await page.goto(`/ask?${observations}&with.minimum_concentration=0.5`);
  const answer = page.getByRole('region', { name: 'Answer', exact: true });
  await expect(answer.getByRole('alert')).toContainText('We couldn’t finish working this out');
  status = 200;
  await answer.getByRole('button', { name: 'Try again' }).click();
  await expect(answer).toContainText('We couldn’t tell whether every row was looked at');
});

test('one row opens the rows it leads to, and the address keeps the trail', async ({ page }) => {
  await page.goto(`/table?${observations}`);
  await page.locator('tbody').getByRole('button', { name: 'ALDER' }).first().click();
  await page.getByRole('link', { name: 'Follow this row from dataset to dataset' }).click();
  await expect(page).toHaveURL(/\/follow\?/);
  await page.locator('.pane').first().getByRole('listitem').getByRole('button').first().click();
  await expect(page.locator('.pane')).toHaveCount(2);
  await expect(page).toHaveURL(/then=/);
  await page.reload();
  await expect(page.locator('.pane')).toHaveCount(2);
  await page.goBack();
  await expect(page.locator('.pane')).toHaveCount(1);
});

test('rows that mention the words are kept apart, and a failed look inside is said', async ({
  page,
}) => {
  await page.route('**/api/catalogs/watershed/entries', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), searchable: true } });
  });
  let down = true;
  await page.route('**/api/search?**', (route) =>
    down
      ? route.fulfill({ status: 503, json: { error: { code: 'server_busy', message: 'busy' } } })
      : route.fulfill({
          json: {
            status: 'ok',
            hasMore: false,
            results: [
              {
                title: 'Alder creek reading',
                snippet: { text: 'Near the <b>zebra</b> crossing', spans: [[12, 17]] },
                locator: {
                  catalogId: 'watershed',
                  dataset: 'observations',
                  primaryKey: { station_code: 'ALDER' },
                },
              },
            ],
          },
        }),
  );
  await page.goto('/find?q=zebra+crossings');
  await expect(page.getByText('We couldn’t look inside the rows of Watershed')).toBeVisible();
  await expect(h1(page)).toHaveText('We couldn’t finish looking for “zebra crossings”');
  down = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(
    page.getByRole('heading', { name: '1 row in Watershed observations' }),
  ).toBeVisible();
  await expect(page.getByText('Near the <b>zebra</b> crossing')).toBeVisible();
  await page.getByRole('link', { name: 'Alder creek reading' }).click();
  await expect(page).toHaveURL(/\/follow\?/);
  await expect(page.locator('.pane')).toHaveCount(1);
});

test('a model is marked in the results, and records of collecting wait below them', async ({
  page,
}) => {
  const entry = (name: string, more: object) => ({
    id: `watershed/${name}`,
    publisher: 'Watershed observatory',
    title: name,
    row: 'One row is one river reading.',
    columns: ['day'],
    joins: 0,
    rows: false,
    kept: false,
    leads: false,
    ...more,
  });
  const entries = [
    entry('Daily readings', { origin: 'publisher', role: 'source_record' }),
    entry('Reading estimates', { origin: 'model', role: 'derived' }),
    entry('Download log', { origin: 'rule', role: 'evidence' }),
  ];
  await page.route('**/api/catalogs/*/entries', (route) =>
    route.fulfill({
      json: {
        publisher: 'Any',
        searchable: false,
        entries: route.request().url().includes('/watershed/') ? entries : [],
      },
    }),
  );
  await page.goto('/find?q=river');
  await expect(h1(page)).toHaveText('3 datasets for “river”');
  await expect(page.locator('.made-warn')).toHaveCount(1);
  await expect(page.locator('.made-warn')).toContainText('come from a computer model');
  await expect(page.getByRole('link', { name: 'Download log' })).toBeHidden();
  await page.getByText('1 of the 3 shows how other data was collected or matched').click();
  await expect(page.getByRole('link', { name: 'Download log' })).toBeVisible();
  /* Asked for by name, it is a result like any other. */
  await page.goto('/find?q=download+log');
  await expect(page.getByRole('link', { name: 'Download log' })).toBeVisible();
});

test('a state leads to tables that can be narrowed to it, and a subject no table has leads to titles', async ({
  page,
}) => {
  const entry = (id: string, title: string, more: object) => ({
    id,
    publisher: 'SpicyGov',
    title,
    row: 'One record.',
    columns: ['title'],
    joins: 0,
    rows: true,
    kept: false,
    leads: false,
    ...more,
  });
  const entries = [
    entry('spicygov/leases', 'Office space the government rents', {
      columns: ['state'],
      states: [{ column: 'state', holds: 'abbr' }],
    }),
    entry('spicygov/congress-bills', 'Bills and resolutions in Congress', {}),
    entry('spicygov/roll-call-votes', 'House and Senate roll-call votes', {}),
  ];
  await page.route('**/api/catalogs/*/entries', (route) =>
    route.fulfill({
      json: {
        publisher: 'Any',
        searchable: false,
        entries: route.request().url().includes('/watershed/') ? entries : [],
      },
    }),
  );
  await page.goto('/find?q=new+mexico');
  await expect(h1(page)).toHaveText(
    'No dataset is only about New Mexico, but 1 can be narrowed to it',
  );
  await expect(page.getByText('We have not checked which of them have rows')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Look for New Mexico rows' })).toHaveAttribute(
    'href',
    '/table?catalog=spicygov&dataset=leases&find=state&is=NM',
  );

  await page.goto('/find?q=rents+in+new+mexico');
  await expect(h1(page)).toHaveText('1 dataset for “rents in new mexico”');
  await expect(page.getByRole('link', { name: 'Look for New Mexico rows' })).toBeVisible();

  await page.goto('/find?q=evictions');
  await expect(h1(page)).toHaveText('No dataset matches “evictions”');
  await expect(
    page.getByRole('link', { name: 'Bills in Congress with “eviction” in the title' }),
  ).toHaveAttribute('href', /^\/ask\?.*dataset=congress-bills.*q=mention.*with\.text=eviction/);

  await page.goto('/find?q=housing');
  await expect(h1(page)).toHaveText('No dataset matches “housing”');
  await expect(page.getByRole('link', { name: /roll-call votes/ })).toHaveCount(0);
});

test('a search that finds nothing offers the closest datasets, and says that is all they are', async ({
  page,
}) => {
  const table = (name: string, title: string) => ({
    id: `watershed/${name}`,
    publisher: 'Any',
    title,
    columns: [],
    joins: 0,
  });
  const entries = [
    table('trips', 'Travel paid for judges'),
    table('schools', 'Schools attended'),
    table('votes', 'Roll-call votes'),
  ];
  await page.route('**/api/catalogs/*/entries', (route) =>
    route.fulfill({
      json: {
        publisher: 'Any',
        searchable: false,
        entries: route.request().url().includes('/watershed/') ? entries : [],
      },
    }),
  );
  let answer: { status?: number; json?: unknown } = { json: { available: false, tables: [] } };
  const asked: (string | null)[] = [];
  await page.route('**/api/closest?**', (route) => {
    asked.push(new URL(route.request().url()).searchParams.get('q'));
    return route.fulfill(answer);
  });
  const closest = page.locator('section', {
    has: page.getByRole('heading', { name: 'The closest datasets' }),
  });
  await page.goto('/find?q=overseas+travel+of+judges');
  await expect(h1(page)).toHaveText('No dataset matches “overseas travel of judges”');
  await expect(closest.getByText('These have some of them.')).toBeVisible();
  await expect(closest.getByRole('listitem')).toHaveText([/Travel paid for judges/]);

  answer = { json: { available: true, tables: ['watershed/schools', 'watershed/trips'] } };
  await page.reload();
  await expect(closest.getByText('closest in meaning, so check')).toBeVisible();
  await expect(closest.getByRole('listitem')).toHaveText([/Schools/, /Travel/]);
  await expect(h1(page)).toHaveText('No dataset matches “overseas travel of judges”');

  /* A model that doesn't answer costs the reader nothing but its own suggestions. */
  answer = { status: 503, json: { error: { code: 'meaning_unavailable', message: '' } } };
  await page.reload();
  await expect(closest.getByRole('listitem')).toHaveText([/Travel paid for judges/]);

  /* A search that finds something never asks. */
  asked.length = 0;
  await page.goto('/find?q=votes');
  await expect(h1(page)).toHaveText('1 dataset for “votes”');
  await expect(closest).toHaveCount(0);
  expect(asked).toEqual([]);
});

test('sources a whole group shares are never said to have built one dataset', async ({ page }) => {
  await page.goto('/sources?catalog=hard-cases&dataset=core-eia860-scd-generators');
  await expect(
    page.getByRole('heading', { name: 'What its group lists as sources' }),
  ).toBeVisible();
  await expect(page.getByText('Used to build this dataset')).toHaveCount(0);
  await page.goto('/dataset?catalog=hard-cases&dataset=core-eia860-scd-generators');
  await expect(page.locator('.map path.loose')).toHaveCount(2);
});

test('each catalog’s rows are searched once, however late the other catalogs open', async ({
  page,
}) => {
  let letOthersOpen = () => {};
  const firstAsked = new Promise<void>((done) => (letOthersOpen = done));
  let letFirstAnswer = () => {};
  const othersAsked = new Promise<void>((done) => (letFirstAnswer = done));
  const opened: string[] = [];
  const asked: string[] = [];
  await page.route('**/api/catalogs/*/entries', async (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
    if (id !== 'watershed') await firstAsked;
    opened.push(id);
    await route.fulfill({ json: { entries: [], searchable: true } });
  });
  await page.route('**/api/search?**', async (route) => {
    const at = new URL(route.request().url()).searchParams;
    asked.push(`${at.get('q')} in ${at.get('catalogId')}`);
    if (at.get('catalogId') === 'watershed' && at.get('q') === 'zebra') {
      letOthersOpen();
      await othersAsked;
    } else if (asked.length > 1) letFirstAnswer();
    await route.fulfill({ json: { status: 'ok', results: [], hasMore: false } }).catch(() => {});
  });
  await page.goto('/find?q=zebra');
  await expect(h1(page)).toHaveText('No dataset matches “zebra”');
  expect(opened.length).toBeGreaterThan(1);
  expect([...asked].sort()).toEqual(opened.map((id) => `zebra in ${id}`).sort());
  /* Another question is a new search in every catalog. */
  asked.length = 0;
  await page.getByRole('searchbox', { name: 'Find data' }).fill('heron');
  await page.getByRole('button', { name: 'Find data' }).click();
  await expect(h1(page)).toHaveText('No dataset matches “heron”');
  expect([...asked].sort()).toEqual(opened.map((id) => `heron in ${id}`).sort());
});

test('versions that list the same columns are not said to be the same', async ({ page }) => {
  await page.goto(`/changes?${observations}`);
  await expect(page.getByText('Which rows changed')).toBeVisible();
  await expect(page.getByText('Whether the columns changed')).toBeVisible();
});

test('the text for an AI assistant names every column and can be copied', async ({ page }) => {
  await page.goto(`/dataset?${observations}`);
  await page.getByRole('link', { name: 'Use this data' }).click();
  const use = page.locator('#use');
  await use.getByRole('button', { name: 'AI assistant' }).click();
  await expect(use).toContainText('concentration');
});

test('a first visit leads to how it works, and its questions are copied ready to paste', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  await page.getByRole('link', { name: 'New here? See how it works' }).click();
  await expect(page).toHaveURL(/\/how-it-works$/);
  const question = 'Which bills in Congress are about insulin, and what has happened to each?';
  await page.getByRole('button', { name: question }).click();
  const box = page.getByRole('dialog', { name: 'Explore with AI' });
  await expect(box.getByRole('status').first()).toHaveText('Copied');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied.endsWith(question)).toBe(true);
  expect(copied.length).toBeGreaterThan(question.length);
});

test('Explore with AI copies a prompt about what is on screen', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const copied = () => page.evaluate(() => navigator.clipboard.readText());
  const press = () =>
    page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('button', { name: 'Explore with AI' })
      .click();
  const box = page.getByRole('dialog', { name: 'Explore with AI' });

  await page.goto('/');
  await press();
  await expect(box.getByRole('status').first()).toHaveText('Copied');
  const site = await copied();
  const { origin } = new URL(page.url());
  expect(site).toContain(`${origin}/api/ai`);
  expect(site).toContain(`${origin}/api/mcp`);

  await page.goto('/find?catalog=watershed');
  await press();
  await expect(box.getByRole('status').first()).toHaveText('Copied');
  const one = await copied();
  expect(one).toContain(`${origin}/api/catalogs/watershed?compact=1`);
  expect(one.match(/\?compact=1'/g)).toHaveLength(1);
  await page.keyboard.press('Escape');

  await page.goto(`/table?${observations}`);
  await press();
  await expect(box.getByRole('status').first()).toHaveText('Copied');
  const text = await copied();
  expect(text).toContain('Watershed observations');
  expect(text).toContain('- concentration (number)');
  /* The address in the prompt has to open, and lead to the rows. */
  const address = /open (\S+dataset=observations)\./.exec(text)?.[1];
  const answer = await page.request.get(address!);
  expect(answer.headers()['content-type']).toContain('text/plain');
  expect(await answer.text()).toContain('9007199254740993,ALDER,0.200000000000000001');

  const { violations } = await new AxeBuilder({ page }).withTags(rules).analyze();
  expect(violations.map((item) => item.id)).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(box).toBeHidden();
});

test('a question on a button is copied at the end of the prompt', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const copied = () => page.evaluate(() => navigator.clipboard.readText());
  const box = page.getByRole('dialog', { name: 'Explore with AI' });
  await page.goto('/');
  /* The offered tables need real catalogs, and this server has only examples. */
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.dataset.exploreAi = '';
    button.dataset.question = 'Why are mail ballots rejected?';
    button.textContent = 'Why are mail ballots rejected?';
    document.querySelector('main')!.prepend(button);
  });
  await page.getByRole('button', { name: 'Why are mail ballots rejected?' }).click();
  await expect(box.getByRole('status').first()).toHaveText('Copied');
  await expect(box).toContainText('Your question is at the end');
  expect(await copied()).toMatch(/My question: Why are mail ballots rejected\?$/);
  await page.keyboard.press('Escape');

  /* The plain button starts over, without the last question. */
  await page
    .getByRole('main')
    .getByRole('button', { name: 'Explore with AI', exact: true })
    .click();
  await expect(box.getByRole('status').first()).toHaveText('Copied');
  await expect(box).toContainText('add your question at the end');
  expect(await copied()).not.toContain('mail ballots');
});

test('Explore with AI says so when the browser refuses to copy', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error('refused'));
  });
  await page.goto('/');
  await page
    .getByRole('main')
    .getByRole('button', { name: 'Explore with AI', exact: true })
    .click();
  const box = page.getByRole('dialog', { name: 'Explore with AI' });
  await expect(box.getByRole('status').first()).toContainText('blocked copying');
  expect(await page.evaluate(() => String(getSelection()))).toContain('My question:');
});

test('bars on a phone are as long as their numbers say', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/ask?${observations}`);
  /* The shared styles, drawn on a page that loads them. This server may take no plain questions. */
  const lengths = await page.evaluate(() => {
    const table = document.createElement('table');
    table.className = 'table ask-table';
    table.innerHTML = `<thead><tr><th>Name</th><th>Rows</th></tr></thead><tbody>${[80, 40, 20]
      .map(
        (share) =>
          `<tr><td>A very long airport name that needs room</td><td><span class="ask-bar"><i style="width:${share}%"></i>1,234,567</span></td></tr>`,
      )
      .join('')}</tbody>`;
    document.querySelector('main')!.append(table);
    return [...table.querySelectorAll('i')].map((bar) => bar.getBoundingClientRect().width);
  });
  expect(lengths[0]).toBeGreaterThan(40);
  expect(lengths[0]! / lengths[1]!).toBeCloseTo(2, 1);
  expect(lengths[0]! / lengths[2]!).toBeCloseTo(4, 1);
});

test('a link whose values did not arrive is said to be unchecked, not absent', async ({ page }) => {
  await page.route('**/api/read', async (route) => {
    if (route.request().postDataJSON().columns)
      return route.fulfill({
        status: 503,
        json: { error: { code: 'server_busy', message: 'busy' } },
      });
    const response = await route.fetch();
    const body = await response.json();
    body.columns = body.columns.filter((name: string) => name !== 'station_code');
    for (const row of body.rows) delete row.station_code;
    await route.fulfill({ response, json: body });
  });
  await page.goto(`/follow?${observations}&row=${encodeURIComponent('{"station_code":"BIRCH"}')}`);
  await expect(page.getByText('We couldn’t check')).toBeVisible();
  await expect(page.getByText('No stated link leads on')).toHaveCount(0);
});

test('a typed value is looked up in the whole table, and the address keeps it', async ({
  page,
}) => {
  const asked: Record<string, any>[] = [];
  await largeTable(page, asked);
  await page.goto(`/table?${observations}`);
  await page.getByRole('button', { name: 'Look up a value' }).click();
  const find = page.getByRole('form', { name: 'Look up one value' });
  /* It opens on the column that names a row, with an example beside an empty box, not in it. */
  const column = find.getByRole('combobox', { name: 'Find rows where' });
  await expect(column.locator('option:checked')).toHaveText('Title');
  await expect(find.getByRole('textbox')).toHaveValue('');
  await expect(find.getByRole('textbox')).toHaveAttribute('placeholder', /^For example, ./);
  /* Another column keeps what was typed. */
  await find.getByRole('textbox').fill('Closed');
  await column.selectOption({ label: 'State' });
  await expect(find.getByRole('textbox')).toHaveValue('Closed');
  const how = find.getByRole('combobox', { name: 'How to match' });
  await expect(how).toHaveValue('contains');
  await how.selectOption('is exactly');
  await find.getByRole('textbox').fill('');
  await find.getByRole('button', { name: 'Find these rows' }).click();
  await expect(find.getByRole('alert')).toHaveText('Type the value to look for.');
  await find.getByRole('textbox').fill('Open');
  await find.getByRole('button', { name: 'Find these rows' }).click();
  await expect(page.getByText('Where State is exactly “Open”')).toBeVisible();
  expect(asked.at(-1)!.filters).toEqual([{ column: 'state', op: 'eq', value: 'Open' }]);
  await expect(page).toHaveURL(/find=state&is=Open/);
  await page.reload();
  await expect(page.getByText('Where State is exactly “Open”')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.getByText('Showing the first 100 rows')).toBeVisible();
  await expect(page).not.toHaveURL(/find=/);
});

test('part of a value is looked up, said and linked as such, and offered when a whole one isn’t found', async ({
  page,
}) => {
  const asked: Record<string, any>[] = [];
  await answers(page, (body) => {
    asked.push(body);
    const [filter] = body.filters ?? [];
    if (!filter) return { continuation: 'more', hasMore: true, nextCursor: 'next' };
    return filter.op === 'eq' || filter.value === 'nowhere'
      ? { rows: [], columns: [], returned: 0, total: 0, continuation: 'complete' }
      : { continuation: 'complete' };
  });
  await page.goto(`/table?${observations}&find=state&is=pen`);
  await expect(page.getByText('No row in the whole table matches')).toBeVisible();
  expect(asked.at(-1)!.filters).toEqual([{ column: 'state', op: 'eq', value: 'pen' }]);
  const find = page.getByRole('form', { name: 'Look up one value' });
  await expect(find.getByRole('textbox')).toHaveValue('pen');
  await page.getByRole('button', { name: 'Look for “pen” anywhere in State' }).click();
  await expect(page.getByText('Where State contains “pen”')).toBeVisible();
  expect(asked.at(-1)!.filters).toEqual([{ column: 'state', op: 'contains', value: 'pen' }]);
  await expect(page).toHaveURL(/find=state&has=pen/);
  await expect(page).toHaveTitle(/where State contains “pen”/);
  await page.reload();
  await expect(page.getByText('Where State contains “pen”')).toBeVisible();
  expect(asked.at(-1)!.filters[0].op).toBe('contains');
  await page.goto(`/table?${observations}&find=state&has=nowhere`);
  await expect(page.getByText('Capital letters don’t count here')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Look for/ })).toHaveCount(0);
  await page.goto(`/table?${observations}&find=state&has=p`);
  await expect(page.getByText('Type at least two letters.')).toBeVisible();
});

test('no match, not finished and not possible are three different answers', async ({ page }) => {
  let reply: Record<string, unknown> = {};
  await answers(page, (body) =>
    body.filters ? reply : { continuation: 'more', hasMore: true, nextCursor: 'next' },
  );
  const look = async (next: Record<string, unknown>) => {
    reply = next;
    await page.goto(`/table?${observations}&find=state&is=Nowhere`);
  };
  const none = page.getByText('No row in the whole table matches');
  await look({ rows: [], returned: 0, total: 0, continuation: 'complete' });
  await expect(none).toBeVisible();
  await expect(page.getByText('Capital letters and spaces count')).toBeVisible();
  await look({ rows: [], returned: 0, continuation: 'unknown' });
  await expect(page.getByText('We couldn’t finish looking through the table')).toBeVisible();
  await expect(none).toHaveCount(0);
  /* A lookup that read all it may would only read the same again. */
  await look({ status: 'unknown', rows: [], returned: 0, error: { code: 'remote_budget' } });
  await expect(page.getByText('We couldn’t finish looking')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Go back to the first rows' })).toBeVisible();
  await expect(none).toHaveCount(0);
  for (const refusal of [
    { reason: 'No filters here.' },
    { error: { code: 'native_scope_refused', message: 'Source-order paging only.' } },
  ]) {
    await look({ status: 'refused', ...refusal, rows: [], returned: 0 });
    await expect(page.getByText('This site can’t look that up')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
    await expect(none).toHaveCount(0);
    /* What was typed stays, so it can be changed and asked again. */
    const form = page.getByRole('form', { name: 'Look up one value' });
    await expect(form.getByRole('textbox')).toHaveValue('Nowhere');
  }
});

test('the keyboard keeps its place while a value is looked up', async ({ page }) => {
  let reply: Record<string, unknown> = {};
  let answer = () => {};
  let held = Promise.resolve();
  await answers(page, (body) =>
    body.filters ? reply : { continuation: 'more', hasMore: true, nextCursor: 'next' },
  );
  /* The route added last is asked first, so this one can hold the answer back. */
  await page.route('**/api/read', async (route) => {
    if (route.request().postDataJSON().filters) await held;
    await route.fallback();
  });
  for (const [next, says] of [
    [{ continuation: 'complete' }, 'Where State contains'],
    [{ status: 'refused', reason: 'No.', rows: [], returned: 0 }, 'This site can’t look that up'],
    [{ rows: [], returned: 0, continuation: 'unknown' }, 'We couldn’t finish looking'],
  ] as const) {
    reply = next;
    held = new Promise<void>((done) => (answer = done));
    await page.goto(`/table?${observations}`);
    await page.getByRole('button', { name: 'Look up a value' }).click();
    const find = page.getByRole('form', { name: 'Look up one value' });
    await find.getByRole('combobox', { name: 'Find rows where' }).selectOption({ label: 'State' });
    await find.getByRole('textbox').fill('Open');
    const button = find.getByRole('button', { name: 'Find these rows' });
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Looking through the table')).toBeVisible();
    await expect(button).toBeFocused();
    answer();
    await expect(page.getByText(says).first()).toBeVisible();
    await expect(button).toBeFocused();
  }
});

test('a copied lookup link asks exactly what the form asked', async ({ page }) => {
  const asked: Record<string, any>[] = [];
  /* The catalog calls the state text, but these rows hold yes and no. */
  await answers(page, (body) => {
    asked.push(body);
    return {
      rows: Array.from({ length: 100 }, (_, at) => ({
        title: `Record ${at}`,
        state: body.filters ? false : at % 2 === 0,
      })),
      returned: 100,
      continuation: body.filters ? 'complete' : 'more',
      ...(body.filters ? {} : { hasMore: true, nextCursor: 'next' }),
    };
  });
  await page.goto(`/table?${observations}`);
  await page.getByRole('button', { name: 'Look up a value' }).click();
  const find = page.getByRole('form', { name: 'Look up one value' });
  await find.getByRole('combobox', { name: 'Find rows where' }).selectOption({ label: 'State' });
  await find.getByRole('combobox', { name: 'is exactly' }).selectOption('No');
  await find.getByRole('button', { name: 'Find these rows' }).click();
  await expect(page.getByText('Where State is exactly No')).toBeVisible();
  const typed = asked.at(-1)!.filters;
  expect(typed).toEqual([{ column: 'state', op: 'eq', value: false }]);
  await page.goto(page.url());
  await expect(page.getByText('Where State is exactly No')).toBeVisible();
  expect(asked.at(-1)!.filters).toEqual(typed);
});

test('a link whose value can’t fit its column says so', async ({ page }) => {
  await answers(page, () => ({ continuation: 'more', hasMore: true, nextCursor: 'next' }));
  await page.goto(`/table?${observations}&find=state&is=abc&as=number`);
  /* The rows hold text, so the value fits after all. */
  await expect(page.getByText('Where State is exactly “abc”')).toBeVisible();
  await page.goto(`/table?${observations}&find=concentration&is=abc`);
  await expect(page.getByText('The value in your link was not looked up')).toBeVisible();
  await expect(page.getByText('Showing the first 100 rows')).toBeVisible();
});

/** The example catalog takes no SQL, so the page is told that it does. */
const allowSql = (page: Page) =>
  page.route('**/ask?**', async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      '&quot;sql&quot;:[0,false]',
      '&quot;sql&quot;:[0,true]',
    );
    await route.fulfill({ response, body });
  });

test('a table taken out stays out, and one from another release says so', async ({ page }) => {
  await allowSql(page);
  let open = () => {};
  const held = new Promise<void>((resolve) => (open = resolve));
  /* The example catalog has only two tables, so a third is made from the second. */
  await page.route('**/api/catalogs/watershed/entries', async (route) => {
    const response = await route.fetch();
    const found = await response.json();
    const stations = found.entries.find((entry: { id: string }) => /stations$/.test(entry.id));
    found.entries.push({ ...stations, id: 'watershed/gauges', title: 'River gauges' });
    await route.fulfill({ json: found });
  });
  await page.route('**/api/catalogs/watershed/table?dataset=gauges', async (route) => {
    await held;
    const response = await route.fetch({
      url: route.request().url().replace('gauges', 'stations'),
    });
    const source = await response.json();
    source.title = 'River gauges';
    source.read.releaseId = 'urn:ddk-viewer:fixture:watershed:release:1';
    await route.fulfill({ json: source });
  });
  await page.goto(`/ask?${observations}&with.minimum_concentration=0.5`);
  await page.getByRole('button', { name: 'Change the SQL' }).click();
  await page.getByRole('button', { name: 'Add a table' }).click();
  await page.getByRole('button', { name: /^Add .*station/i }).click();
  await page.getByRole('button', { name: 'Add a table' }).click();
  await page.getByRole('button', { name: 'Add River gauges' }).click();
  await page.getByRole('button', { name: /^Remove .*station/i }).click();
  await expect(page.getByText('may come from different versions')).toHaveCount(0);
  open();
  await expect(page.getByRole('button', { name: 'Remove River gauges' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Remove/ })).toHaveCount(1);
  await expect(page.getByText('may come from different versions')).toBeVisible();
});

test('a reader’s SQL can use another table, and an old answer says it is old', async ({ page }) => {
  const asked: Record<string, any>[] = [];
  await allowSql(page);
  await page.route('**/api/sql', async (route) => {
    asked.push(route.request().postDataJSON());
    await route.fulfill({
      json: {
        status: 'ok',
        transport: 'ddk-exact-json-v1',
        columns: ['name'],
        rows: [{ name: 'Alder Creek' }],
        returned: 1,
        total: 1,
      },
    });
  });
  await page.goto(`/ask?${observations}&with.minimum_concentration=0.5`);
  const answer = page.getByRole('region', { name: 'Answer', exact: true });
  await expect(answer).toContainText(/\d+ rows?/);
  await page.getByRole('button', { name: 'Change the SQL' }).click();
  await page.getByRole('button', { name: 'Add a table' }).click();
  await page.getByRole('searchbox', { name: 'Find a table in this catalog' }).fill('station');
  await page.getByRole('button', { name: /^Add .*station/i }).click();
  await expect(page.getByRole('button', { name: 'Add a table' })).toHaveCount(0);
  await expect(
    page.getByText('JOIN stations ON records.station_code = stations.code'),
  ).toBeVisible();
  await expect(page.getByRole('searchbox', { name: 'Find a table in this catalog' })).toHaveCount(
    0,
  );
  await expect(page.getByText('may come from different versions')).toHaveCount(0);
  await expect(answer).not.toContainText('You have changed the SQL');
  await page.getByRole('textbox', { name: 'Your SQL' }).fill('SELECT name FROM stations');
  await expect(answer).toContainText('You have changed the SQL since this answer');
  await page.getByRole('button', { name: 'Run it' }).click();
  await expect(answer).toContainText('Alder Creek');
  await expect(page.getByText('Alder Creek')).toBeInViewport();
  await expect(answer).not.toContainText('You have changed the SQL');
  expect(Object.keys(asked[0]!.bindings)).toEqual(['records', 'stations']);
  await expect(page).toHaveURL(/table=stations/);
  await page.reload();
  /* The link opens on its answer, with the same tables, under a heading that is about the SQL. */
  await expect(answer).toContainText('Alder Creek');
  await expect(
    page.getByRole('heading', { level: 1, name: 'The answer to the SQL in this link' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: /^Remove/ })).toBeVisible();
  await expect(page).toHaveTitle(/^The answer to the SQL in this link · /);
  expect(asked).toHaveLength(2);
  expect(asked[1]).toEqual(asked[0]);
});

test('a value in a link that can’t fit is named, not called missing', async ({ page }) => {
  await page.goto(`/ask?${observations}&with.minimum_concentration=abc`);
  const answer = page.getByRole('region', { name: 'Answer', exact: true });
  await expect(answer).toContainText(/“abc” doesn’t fit .*, which takes a number/);
  await expect(answer).not.toContainText('Fill in what is missing');
});

/** The example catalog's rows are inside it, so the page is told that they're in files a browser can open. */
const allowHere = async (page: Page, engine: string) => {
  await page.route('**/ask?**', async (route) => {
    const response = await route.fetch();
    const path = '&quot;path&quot;:[0,&quot;recipes/observations-minimum.sql&quot;]';
    const body = (await response.text())
      .replace('&quot;inBrowser&quot;:[0,false]', '&quot;inBrowser&quot;:[0,true]')
      .replace(path, `${path},&quot;here&quot;:[0,true]`);
    await route.fulfill({ response, body });
  });
  await page.route('**/api/files', (route) =>
    route.fulfill({
      json: { tables: [{ name: 'records', urls: ['https://a.example/a.parquet'] }] },
    }),
  );
  /* The real engine fetches a part of itself from its maker's site, which a test shouldn't depend on. */
  await page.route('**/_astro/engine.*.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `export class Stopped extends Error { constructor(why) { super(why); this.why = why; } }
        export async function workOut(work) { ${engine} }`,
    }),
  );
};

test('a question the server can’t run waits for the reader, then runs in their browser', async ({
  page,
}) => {
  const sent: string[] = [];
  page.on('request', (request) => sent.push(new URL(request.url()).pathname));
  await allowHere(
    page,
    'return { rows: [{ id: work.sql }], columns: ["id"], types: ["VARCHAR"], more: false };',
  );
  await page.goto(`/ask?${observations}&with.minimum_concentration=0.5`);
  const answer = page.getByRole('region', { name: 'Answer', exact: true });
  await expect(answer).toContainText('Your browser can work this out');
  await expect(answer).toContainText('The first answer downloads about 13 MB');
  expect(sent.filter((path) => /engine|api\/files/.test(path))).toEqual([]);
  await page.getByRole('button', { name: 'Show the answer' }).click();
  /* The reader's number is in the SQL that ran. */
  await expect(answer).toContainText('0.5');
  await expect(answer).toContainText('1 row');
  await expect(page.getByText('In your browser, from the publisher’s files')).toBeVisible();
  expect(sent).not.toContain('/api/query');
  expect(sent).not.toContain('/api/sql');
  /* Their own SQL runs in the same place. */
  await page.getByRole('button', { name: 'Change the SQL' }).click();
  await page.getByRole('textbox', { name: 'Your SQL' }).fill('SELECT 42 AS mine');
  await page.getByRole('button', { name: 'Run it' }).click();
  await expect(answer).toContainText('SELECT 42 AS mine');
  expect(sent).not.toContain('/api/sql');
  const { violations } = await new AxeBuilder({ page }).withTags(rules).analyze();
  expect(violations.map((item) => item.id)).toEqual([]);
});

test('SQL in a link shows its answer on opening, and a browser is only asked when the server can’t', async ({
  page,
}) => {
  const long = `${'Words before. '.repeat(20)}about 220,000 comments`;
  let busy = false;
  const asked: Record<string, any>[] = [];
  const sent: string[] = [];
  page.on('request', (request) => sent.push(new URL(request.url()).pathname));
  await allowHere(
    page,
    'return { rows: [{ id: "from the browser" }], columns: ["id"], types: ["VARCHAR"], more: false };',
  );
  await page.route('**/ask?**', async (route) => {
    const response = await route.fetch();
    const body = (await response.text())
      .replace('&quot;inBrowser&quot;:[0,false]', '&quot;inBrowser&quot;:[0,true]')
      .replace('&quot;assistant&quot;:[0,false]', '&quot;assistant&quot;:[0,true]');
    await route.fulfill({ response, body });
  });
  await page.route('**/api/sql', async (route) => {
    asked.push(route.request().postDataJSON());
    if (busy)
      return route.fulfill({
        status: 503,
        json: { error: { code: 'server_busy', message: 'Try again shortly.' } },
      });
    return route.fulfill({
      json: {
        status: 'ok',
        transport: 'ddk-exact-json-v1',
        columns: ['says'],
        rows: [{ says: long }],
        returned: 1,
        hasMore: false,
      },
    });
  });
  const sql = 'SELECT note AS says FROM records LIMIT 1';
  await page.goto(`/ask?${observations}&${new URLSearchParams({ sql })}`);
  const answer = page.getByRole('region', { name: 'Answer', exact: true });
  /* The end of a long text is on the page, not cut off as it would be in a table. */
  await expect(answer.getByText('about 220,000 comments')).toBeVisible();
  await expect(answer.getByRole('table')).toHaveCount(0);
  await expect(page.getByText('On this site’s server, from the publisher’s files')).toBeVisible();
  expect(asked).toHaveLength(1);
  expect(asked[0]!.sql).toBe(sql);
  expect(sent.filter((path) => /engine|api\/files/.test(path))).toEqual([]);
  const { violations } = await new AxeBuilder({ page }).withTags(rules).analyze();
  expect(violations.map((item) => item.id)).toEqual([]);

  /* A download never starts by itself. */
  busy = true;
  await page.reload();
  await expect(answer).toContainText('Your browser can work this out');
  expect(sent.filter((path) => /engine|api\/files/.test(path))).toEqual([]);
  await answer.getByRole('button', { name: 'Show the answer' }).click();
  await expect(answer).toContainText('from the browser');
  expect(asked).toHaveLength(2);
});

test('a link to a row opens at the words it points to in a long text', async ({ page }) => {
  await page.route('**/api/read', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const row of body.rows)
      row.note = `${'A line of the notice.\n'.repeat(400)}We got about\n220,000 comments.${'\nMore.'.repeat(400)}`;
    await route.fulfill({ response, json: body });
  });
  const row = `/table?${new URLSearchParams({ catalog: 'watershed', dataset: 'observations', row: '{"id":9007199254740999}' })}`;
  await page.goto(`${row}&mark=About+220,000+comments`);
  await expect(page.locator('mark')).toHaveText(/about\s220,000 comments/);
  await expect(page.locator('mark')).toBeInViewport();
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.evaluate((mode) => (document.documentElement.dataset.mode = mode), colorScheme);
    const [words, row] = await page
      .locator('mark')
      .evaluate((mark) =>
        [mark, mark.closest('.opened-row')!].map((e) => getComputedStyle(e).backgroundColor),
      );
    expect(words).not.toBe(row);
  }
  await page.getByRole('button', { name: /^Show all \d+ lines/ }).click();
  await expect(page.locator('mark')).toHaveCount(1);
  await page.goto(`${row}&mark=zebra`);
  await expect(page.getByText('they aren’t in this row now')).toBeVisible();
});

test('a question that reads a lot asks before it goes on, and says when to give up', async ({
  page,
}) => {
  await allowHere(page, 'work.onRead(48e6); throw new Stopped("size");');
  await page.goto(`/ask?${observations}&with.minimum_concentration=0.5`);
  const answer = page.getByRole('region', { name: 'Answer', exact: true });
  await page.getByRole('button', { name: 'Show the answer' }).click();
  await expect(answer).toContainText('This needs more than 50 MB of the publisher’s files');
  await answer.getByRole('button', { name: 'Go on' }).click();
  await expect(answer).toContainText('more than 300 MB, which is too much for a browser');
  await expect(answer.getByRole('button', { name: 'Go on' })).toHaveCount(0);
});

/** The example's rows are inside its catalog, so the page is told that a browser can open them as files. */
const allowSheets = async (page: Page, engine: string, bytes = 10) => {
  await page.route('**/table?**', async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      '&quot;opens&quot;:[0,false]',
      '&quot;opens&quot;:[0,true]',
    );
    await route.fulfill({ response, body });
  });
  await page.route('**/api/files', (route) =>
    route.fulfill({
      json: { tables: [{ name: 'rows', urls: ['https://a.example/a.parquet'], bytes }] },
    }),
  );
  await page.route('**/_astro/engine.*.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `export class Stopped extends Error { constructor(why) { super(why); this.why = why; } }
        export async function makeSheet(work) { ${engine} }`,
    }),
  );
};
const manyRows = () => ({
  columns: ['title', 'day'],
  rows: Array.from({ length: 30 }, (_, at) => ({
    title: `Record ${at}`,
    day: { type: 'date', days: { $number: String(14792 - at) } },
  })),
  returned: 30,
  hasMore: true,
});

test('the rows on the page are saved as a spreadsheet with dates, named as only the newest', async ({
  page,
}) => {
  await listsDay(page);
  await answers(page, manyRows);
  await page.goto(`/table?${observations}`);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download these 30 rows (CSV)' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/_from-the-newest-30-rows.*\.csv$/);
  const [head, first] = await cellsOf(file);
  expect([head, first]).toEqual([
    ['title', 'day'],
    ['Record 0', '2010-07-02'],
  ]);
  /* This catalog's files can't be opened by a browser, so nothing offers every row. */
  await expect(page.getByRole('button', { name: /every row|Download all/ })).toHaveCount(0);
});

test('every row that matches is saved from the whole table, under a name with the filter', async ({
  page,
}) => {
  await answers(page, manyRows);
  await allowSheets(page, 'return { file: new Blob([work.sql]), rows: 4210 };');
  await page.goto(`/table?${observations}&find=title&is=O%27Hare`);
  const download = page.waitForEvent('download');
  await page
    .getByRole('button', { name: 'Download every matching row in the table (CSV)' })
    .click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/_title-is-o-hare\.csv$/);
  expect(await readFile((await file.path())!, 'utf8')).toBe(
    `SELECT * FROM "rows" WHERE "title" = 'O''Hare'`,
  );
  await expect(page.getByText('Saved all 4,210 rows.')).toBeVisible();
  const { violations } = await new AxeBuilder({ page }).withTags(rules).analyze();
  expect(violations.map((item) => item.id)).toEqual([]);
});

test('a table too large for a spreadsheet asks first, and never saves part of it as all of it', async ({
  page,
}) => {
  let saved = 0;
  page.on('download', () => (saved += 1));
  await answers(page, manyRows);
  await allowSheets(
    page,
    'return { file: new Blob(["a"]), rows: 640000, why: "size" };',
    2_100_000_000,
  );
  await page.goto(`/table?${observations}`);
  await page.getByRole('button', { name: /^Download (every row|all|the first)/ }).click();
  await expect(page.getByText('This table’s files are 2.1 GB.')).toBeVisible();
  await page.getByRole('button', { name: 'Make the spreadsheet' }).click();
  await expect(page.getByText('This isn’t every row.')).toBeVisible();
  expect(saved).toBe(0);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save the first 640,000 rows' }).click();
  expect((await download).suggestedFilename()).toMatch(/_first-640000-rows\.csv$/);
  await expect(page.getByText('There are more that aren’t in the file')).toBeVisible();
});

test('a spreadsheet that fails saves nothing and says so', async ({ page }) => {
  let saved = 0;
  page.on('download', () => (saved += 1));
  await answers(page, manyRows);
  await allowSheets(page, 'work.onRows(20000); throw new Error("lost");');
  await page.goto(`/table?${observations}`);
  await page.getByRole('button', { name: /^Download (every row|all|the first)/ }).click();
  await expect(page.getByText('The spreadsheet wasn’t made, so nothing was saved.')).toBeVisible();
  expect(saved).toBe(0);
});

test('an answer with more rows than the page shows can be saved whole, by the real engine', async ({
  page,
}) => {
  await page.route('**/ask?**', async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      '&quot;inBrowser&quot;:[0,false]',
      '&quot;inBrowser&quot;:[0,true]',
    );
    await route.fulfill({ response, body });
  });
  /* With no files to read, the engine needs nothing from its maker's site. */
  await page.route('**/api/files', (route) => route.fulfill({ json: { tables: [] } }));
  await page.goto(`/ask?${observations}`);
  await page.getByRole('button', { name: 'Change the SQL' }).click();
  await page
    .getByRole('textbox', { name: 'Your SQL' })
    .fill("SELECT i AS n, DATE '2010-07-02' AS day FROM range(250000) t(i)");
  await page.getByRole('button', { name: 'Run it' }).click();
  await expect(page.getByText('More than 100 rows')).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download every row of this answer (CSV)' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/_my-own-sql\.csv$/);
  const lines = await cellsOf(file);
  expect(lines).toHaveLength(250_001);
  expect([lines[0], lines[1], lines.at(-1)]).toEqual([
    ['n', 'day'],
    ['0', '2010-07-02'],
    ['249999', '2010-07-02'],
  ]);
  await expect(page.getByText('Saved all 250,000 rows.')).toBeVisible();
});

test('one dataset’s connections open on things it carries itself', async ({ page }) => {
  await page.goto(`/connections?${observations}`);
  await expect(page.getByRole('heading', { name: 'What ties the data together' })).toHaveCount(0);
  const both = page.locator('#both');
  await expect(both.getByRole('checkbox', { checked: true })).not.toHaveCount(0);
  await expect(both.getByRole('list')).toContainText(/observations/i);
});

test('a table wider than a phone says so, and its arrows bring each column in', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/table?${observations}`);
  await expect(page.getByText('Columns 1 and 2 of 7')).toBeVisible();
  const later = page.getByRole('button', { name: 'Later columns' });
  /* Dates and amounts come first, so the last column is one of the plain ones. */
  const last = page.getByRole('columnheader').last();
  await expect(last).not.toBeInViewport();
  for (let press = 0; press < 7 && (await later.isEnabled()); press += 1) {
    const before = await page.getByText(/^Columns? 1/).textContent();
    await later.click();
    await expect(page.getByText(before!, { exact: true })).toHaveCount(0);
  }
  await expect(page.getByText(/^Column 1, and column.* 7 of 7$/)).toBeVisible();
  await expect(later).toBeDisabled();
  await expect(last).toBeInViewport();
  /* The nested column shows its JSON here, which is wide. Without it the rest fits a desktop. */
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: 'Choose columns' }).click();
  await page.getByRole('button', { name: 'Remove Nested readings' }).click();
  await expect(later).toHaveCount(0);
});

test('the About page rounds and says JSON in words, and the Rows page keeps values as published', async ({
  page,
}) => {
  const code = (at: number) => `${at}b`.padStart(8, '0').repeat(8);
  await answers(page, () => ({
    columns: ['record_id', 'title', 'cost', 'office'],
    rows: Array.from({ length: 30 }, (_, at) => ({
      record_id: code(at),
      title: `Record ${at}`,
      cost: { $number: `${at + 1}.123456` },
      office: JSON.stringify({ name: `Office ${at}`, open: true }),
    })),
    returned: 30,
    total: 30,
  }));
  await page.goto(`/table?${observations}`);
  await expect(page.getByRole('cell', { name: '1.123456', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '{"name":"Office 0","open":true}' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Record ID' })).toHaveCount(0);
  await expect(page.getByText('“Record ID” is hidden')).toBeVisible();
  await page.getByRole('button', { name: 'Show the long codes' }).click();
  await expect(page.getByRole('cell', { name: code(0) })).toBeVisible();
  await page.getByRole('button', { name: 'Record 0' }).click();
  const row = page.getByRole('region', { name: 'Record 0' });
  await expect(row.getByText('Office 0')).toBeVisible();
  await expect(row.getByText(code(0))).toHaveCount(0);
  await row.getByRole('button', { name: 'Show 1 value made for computers' }).click();
  await expect(row.getByText(code(0))).toBeVisible();
  /* The server's own first rows are taken out, so the page asks for these. */
  await page.route('**/dataset?**', async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/&quot;front&quot;:\[0,/, '&quot;gone&quot;:[0,');
    await route.fulfill({ response, body });
  });
  await page.goto(`/dataset?${observations}`);
  const rows = page.getByRole('region', { name: 'The first rows' });
  await expect(rows.getByRole('cell', { name: /^\d+\.12$/ }).first()).toBeVisible();
  await expect(rows.getByText(/Name: Office \d+; Open: Yes/).first()).toBeVisible();
  await expect(rows.getByText('Numbers are rounded here.')).toBeVisible();
});

test('an opened row reads as words, and keeps the exact value', async ({ page }) => {
  await answers(page, () => ({
    columns: ['title', 'day', 'people', 'deep', 'raw'],
    rows: Array.from({ length: 30 }, (_, at) => ({
      title: `Record ${at}`,
      day: { type: 'date', days: { $number: String(20000 + at) } },
      people: [{ name: 'Ada', votes: { $number: '9007199254740993' } }, { name: 'Ben' }],
      deep: { one: { two: { three: { four: 'bottom' } } } },
      raw: { type: 'binary', encoding: 'base64', value: 'AAEC' },
    })),
    returned: 30,
    total: 30,
  }));
  await page.goto(`/table?${observations}`);
  await page.getByRole('button', { name: 'Record 0' }).click();
  const row = page.getByRole('region', { name: 'Record 0' });
  await expect(row.getByText('Oct 4, 2024')).toBeVisible();
  await expect(row.getByText('2024-10-04')).toBeVisible();
  await expect(row.getByRole('cell', { name: '9007199254740993' })).toBeVisible();
  await expect(row.getByRole('cell', { name: 'Not in this one' })).toBeVisible();
  await expect(row.getByText('bottom')).toHaveCount(0);
  await row.getByRole('button', { name: 'Open the next level' }).click();
  await expect(row.getByText('bottom')).toBeVisible();
  await row.getByRole('button', { name: 'Show as JSON' }).first().click();
  await expect(row.getByText('"votes": 9007199254740993')).toBeVisible();
  await expect(row.getByText('3 bytes, not text')).toBeVisible();
  const saved = page.waitForEvent('download');
  await row.getByRole('button', { name: 'Download them' }).click();
  expect((await saved).suggestedFilename()).toBe('raw.bin');
});

test('without rows, nothing on the page asks for a bar or leads to the rows first', async ({
  page,
}) => {
  const actions = page.locator('.front-side .actions');
  await page.route('**/api/read', (route) =>
    route.fulfill({ status: 502, json: { error: { code: 'x', message: 'x' } } }),
  );
  await page.goto(`/table?${observations}`);
  await expect(page.getByRole('heading', { name: 'The rows didn’t open' })).toBeVisible();
  await expect(page.getByText('Choose a bar')).toHaveCount(0);
  /* The server's own first rows are taken out, so the page asks for them itself. */
  await page.route('**/dataset?**', async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/&quot;front&quot;:\[0,/, '&quot;gone&quot;:[0,');
    await route.fulfill({ response, body });
  });
  await page.goto(`/dataset?${observations}`);
  await expect(actions.getByRole('link', { name: 'Try the rows' })).toBeVisible();
  await expect(actions.getByRole('link', { name: /^See all \d+ columns$/ })).toBeVisible();
  await expect(actions.getByRole('link', { name: 'Browse the rows' })).toHaveCount(0);
});

test('a read that stopped early without rows still offers to try them', async ({ page }) => {
  let continuation = 'unknown';
  let counted = true;
  await answers(page, () => ({ rows: [], returned: 0, continuation }));
  await page.route('**/dataset?**', async (route) => {
    const response = await route.fetch();
    const whole = (await response.text()).replace(/&quot;front&quot;:\[0,/, '&quot;gone&quot;:[0,');
    const body = counted ? whole : whole.replace(/,&quot;rows&quot;:\[0,&quot;14&quot;\]/, '');
    await route.fulfill({ response, body });
  });
  const again = page.locator('.front-side .actions').getByRole('link', { name: 'Try the rows' });
  counted = false;
  await page.goto(`/dataset?${observations}`);
  await expect(page.getByText('we couldn’t tell whether there are any')).toBeVisible();
  await expect(again).toBeVisible();
  /* The catalog says this table has 14 rows, so an empty answer is not the end of it. */
  continuation = 'complete';
  counted = true;
  await page.goto(`/dataset?${observations}`);
  const lost = page.getByText('No rows came back, but the catalog lists 14 rows');
  await expect(lost).toBeVisible();
  await expect(again).toBeVisible();
  continuation = 'unknown';
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(lost).toBeVisible();
  continuation = 'complete';
  counted = false;
  await page.goto(`/dataset?${observations}`);
  await expect(page.getByText('This table opened and has no rows in it')).toBeVisible();
  await expect(again).toHaveCount(0);
});

test('what the publisher wrote sits below the answer, with its author and date', async ({
  page,
}) => {
  await page.goto(`/ask?${observations}&with.minimum_concentration=0.5`);
  const note = page.getByRole('article');
  await expect(note.getByRole('heading')).toHaveText(
    'How can I connect example measurements to station names?',
  );
  await expect(note).toContainText(
    'Written by DDK viewer example publisher. Last reviewed November 7, 2026.',
  );
  await note.getByRole('link', { name: 'Understand station names' }).click();
  await expect(page).toHaveURL(/\/dataset\?.*dataset=stations/);
  await page.goto('/ask?catalog=grants');
  await expect(page.getByRole('article')).toContainText('How can I find the program');
});

test('nothing recorded as missing is not said to be complete', async ({ page }) => {
  await page.goto(`/sources?${observations}`);
  await expect(page.getByText('That is not proof that nothing is missing.')).toBeVisible();
});

test('a dataset’s own page says what its IDs stand for, and the table keeps them as published', async ({
  page,
}) => {
  await page.goto('/dataset?catalog=grants&dataset=awards');
  const rows = page.locator('.picture table.rows');
  const name = rows.getByRole('link', { name: 'Neighborhood support' });
  await expect(name).toBeVisible();
  await expect(rows.getByRole('button', { name: 'NEIGHBOR' })).toBeVisible();
  await page.goto('/table?catalog=grants&dataset=awards');
  await expect(page.getByText('NEIGHBOR').first()).toBeVisible();
  await expect(page.getByText('Neighborhood support')).toHaveCount(0);
  await page.goBack();
  await name.click();
  await expect(page).toHaveURL(/dataset=programs/);
  await expect(page.getByText('Neighborhood support').first()).toBeVisible();
});

test('a dataset’s page keeps its IDs and says so when the names can’t be read', async ({
  page,
}) => {
  await page.route('**/api/read', (route) =>
    route.request().postData()?.includes(':programs')
      ? route.fulfill({ status: 503, json: { error: { code: 'down', message: 'down' } } })
      : route.continue(),
  );
  await page.goto('/dataset?catalog=grants&dataset=awards');
  await expect(page.getByText('We couldn’t look up the names for')).toBeVisible();
  await expect(page.locator('.picture table.rows')).toContainText('NEIGHBOR');
});

test('the row read out under a chart goes by its name too', async ({ page }) => {
  await page.goto(`/dataset?${observations}`);
  await expect(page.locator('.readout .what')).toHaveText('Alder Creek (current register)');
});

test('linking tables fold below the rest and are left out of the count, but turn up by name', async ({
  page,
}) => {
  await page.route('**/api/catalogs/grants/entries', async (route) => {
    const answer = await (await route.fetch()).json();
    for (const entry of answer.entries) if (entry.id === 'grants/programs') entry.linking = true;
    await route.fulfill({ json: answer });
  });
  await page.goto('/find?catalog=grants');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^1 dataset/);
  const link = page.getByRole('link', { name: 'Synthetic grant programs' });
  await expect(link).toBeHidden();
  await page.getByText('1 linking table').click();
  await expect(link).toBeVisible();
  await page.goto('/find?catalog=grants&q=grant+programs');
  await expect(link).toBeVisible();
  await expect(page.locator('summary', { hasText: '1 linking table' })).toHaveCount(0);
  /* It was searched, so the line that says what was checked has to include it. */
  await expect(page.getByText(/columns of 1 dataset and 1 linking table$/).first()).toBeAttached();
});

test('a shared link shows its own title and a picture that opens', async ({ page, request }) => {
  await page.goto(`/dataset?${observations}&utm_source=linkedin`);
  const said = (name: string) =>
    page.locator(`meta[property="og:${name}"]`).getAttribute('content');
  expect(await said('title')).toBe(await page.title());
  expect(await said('description')).toBeTruthy();
  expect(await said('url')).toMatch(new RegExp(`/dataset\\?${observations}$`));
  const picture = await request.get((await said('image'))!);
  expect(picture.headers()['content-type']).toBe('image/png');
  expect((await request.get('/apple-touch-icon.png')).ok()).toBe(true);
});

test('the head of a page gives an assistant the JSON of its catalog, or of every catalog', async ({
  request,
}) => {
  /* The server may name itself localhost where the test says 127.0.0.1. */
  const addressOf = (href: string) => href.replace(/^https?:\/\/[^/]+/, '');
  const given = async (path: string) => {
    const page = await (await request.get(path)).text();
    const meta = /<meta name="catalog-json" content="([^"]+)"/.exec(page)?.[1]?.split(' ') ?? [];
    const links = [
      ...page.matchAll(/<link rel="alternate" type="application\/json"[^>]* href="([^"]+)"/g),
    ].map(([, href]) => href);
    expect(links).toEqual(meta);
    return meta.map(addressOf);
  };
  const watershed = '/api/catalogs/watershed?compact=1';
  for (const path of [
    `/dataset?${observations}`,
    `/table?${observations}`,
    '/find?catalog=watershed',
  ])
    expect(await given(path)).toEqual([watershed]);
  const all = await given('/');
  expect(all.length).toBeGreaterThan(1);
  expect(all).toContain(watershed);
  const { catalog } = await (await request.get(watershed)).json();
  expect(catalog.datasets.length).toBeGreaterThan(0);
});

test('search engines get a list of every page, and connections add up', async ({ page }) => {
  const robots = await (await page.request.get('/robots.txt')).text();
  expect(robots).toMatch(/^Sitemap: http.*\/sitemap\.xml$/m);
  const map = await page.request.get('/sitemap.xml');
  expect(map.headers()['content-type']).toContain('xml');
  const text = await map.text();
  expect(text).toContain('/dataset?catalog=watershed&amp;dataset=observations</loc>');
  await page.goto('/find?q=water&utm_source=x');
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', /\/find\?q=water$/);
  expect(await (await page.request.get('/api/people?q=Georgia+Power')).json()).toEqual({
    tables: [],
  });
  await page.goto('/connections');
  const said = (await page.locator('.lead').first().innerText()).match(/(\d+) of (\d+) datasets/)!;
  const rest = await page.getByText('have no listed links').innerText();
  expect(rest).toContain(`${Number(said[2]) - Number(said[1])} of the ${said[2]} datasets`);
});

test('a search for something named in a table’s rows leads to those rows', async ({ page }) => {
  const from = /(&quot;subjects&quot;:).*?(,&quot;start&quot;)/;
  const subject =
    '[1,[[0,{&quot;id&quot;:[0,&quot;watershed/stations&quot;],&quot;column&quot;:[0,&quot;station_name&quot;],&quot;holds&quot;:[0,&quot;Station visits&quot;]}]]]';
  await page.route('**/find?*', async (route) => {
    const response = await route.fetch();
    const text = await response.text();
    expect(text).toMatch(from);
    await route.fulfill({ response, body: text.replace(from, `$1${subject}$2`) });
  });
  await page.route('**/api/catalogs/watershed/entries', async (route) => {
    const answer = await (await route.fetch()).json();
    answer.entries
      .find(({ id }: { id: string }) => id === 'watershed/stations')
      .columns.push('station_name');
    await route.fulfill({ json: answer });
  });
  let tables = ['watershed/stations|station_name'];
  await page.route('**/api/people?*', (route) => route.fulfill({ json: { tables } }));
  /* "of" is in nobody's name, so this asks because of the table alone. */
  await page.goto('/find?q=price+of+zanzibar');
  await expect(page.getByRole('heading', { name: 'Tables with rows for it' })).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Station visits with “zanzibar” in the station name' }),
  ).toHaveAttribute('href', /dataset=stations&find=station_name&has=zanzibar$/);
  tables = [];
  await page.goto('/find?q=zanzibar');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('No dataset');
  await expect(page.getByText('Station visits')).toHaveCount(0);
});
