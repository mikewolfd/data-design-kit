import { expect, test, type Page } from '@playwright/test';

/* A button that changes the page must not drop the keyboard to the top or leave the old title. */
const observations = 'catalog=watershed&dataset=observations';
const site = ' · DDK Data Warehouse';
const heading = (page: Page) => page.getByRole('heading', { level: 1 });
const lost = (page: Page) => page.evaluate(() => document.activeElement === document.body);

test('a search from a button names the tab and moves to the new heading', async ({ page }) => {
  await page.goto('/find?q=water+zebra');
  await expect(page).toHaveTitle(`water zebra: search${site}`);
  const word = page.getByRole('button', { name: /^water \(\d+\)$/ });
  await word.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\?q=water$/);
  await expect(page).toHaveTitle(`water: search${site}`);
  await expect(heading(page)).toBeFocused();
  await expect(heading(page)).toContainText('for “water”');

  await page.goBack();
  await expect(page).toHaveTitle(`water zebra: search${site}`);
  await expect(heading(page)).toBeFocused();
});

test('typed words name the tab, and a publisher keeps the keyboard on its tag', async ({
  page,
}) => {
  await page.goto('/find');
  await expect(page).toHaveTitle(`Find data${site}`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('datasets');
  await page.getByRole('searchbox', { name: 'Find data' }).fill('water');
  await page.keyboard.press('Enter');
  await expect(page).toHaveTitle(`water: search${site}`);
  await expect(heading(page)).toBeFocused();

  const tag = page.getByRole('group', { name: 'Whose tables to show' }).getByRole('button').nth(1);
  await tag.focus();
  await page.keyboard.press('Enter');
  await expect(tag).toHaveAttribute('aria-pressed', 'true');
  await expect(tag).toBeFocused();
  await expect(page).toHaveTitle(/^water from .+: search · /);
  const title = await page.title();
  await page.reload();
  await expect(page).toHaveTitle(title);
});

test('the last “Show more” goes on at the first new result', async ({ page }) => {
  await page.goto('/find?q=bill');
  const list = page.locator('ol:has(> li.answer)').first();
  await expect(list).toBeVisible();
  await expect(heading(page)).not.toContainText('so far');
  const more = list.locator('xpath=following-sibling::button');
  const results = list.locator('> li');
  await expect(more).toBeVisible();
  let before = 0;
  while ((await more.count()) > 0) {
    before = await results.count();
    await more.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => results.count()).toBeGreaterThan(before);
  }
  await expect(results.nth(before).getByRole('link').first()).toBeFocused();
});

for (const press of ['click', 'Enter'] as const)
  test(`“Show more” columns works when pressed before its script arrives, by ${press}`, async ({
    page,
  }) => {
    let arrive = () => {};
    const arrived = new Promise<void>((done) => (arrive = done));
    await page.route('**/_astro/ColumnFinder*.js', async (route) => {
      await arrived;
      await route.continue();
    });
    await page.goto('/dataset?catalog=congress&dataset=witnesses');
    const part = page.locator('astro-island[opts*="ColumnFinder"]');
    const columns = part.locator('ul.rules > li');
    const more = part.getByRole('button', { name: /^Show the other \d+$/ });
    await expect(columns).toHaveCount(8);
    if (press === 'click') await more.click();
    else await more.press('Enter');
    await expect(part).toHaveAttribute('ssr');
    await expect(columns).toHaveCount(8);
    arrive();
    /* The other two only trace a file, so they wait behind a button of their own. */
    await expect(columns).toHaveCount(19);
    await expect(more).toHaveCount(0);
  });

test('another question names the tab and is read out as the heading', async ({ page }) => {
  await page.goto('/ask?catalog=congress&dataset=detail');
  const others = page.getByRole('navigation', { name: 'Other questions' }).getByRole('listitem');
  const words = (await others.first().textContent())!;
  await others.first().getByRole('button').focus();
  await page.keyboard.press('Enter');
  await expect(heading(page)).toHaveText(words);
  await expect(heading(page)).toBeFocused();
  await expect(page).toHaveTitle(`${words} · Document details${site}`);
  await page.reload();
  await expect(page).toHaveTitle(`${words} · Document details${site}`);
});

/** Astro writes each value a component is given as a pair: 0 for one value, 1 for a list. */
const packed = (value: unknown): unknown =>
  Array.isArray(value)
    ? [1, value.map(packed)]
    : value && typeof value === 'object'
      ? [0, Object.fromEntries(Object.entries(value).map(([key, item]) => [key, packed(item)]))]
      : [0, value];

test('a question that fits any table is read out too', async ({ page }) => {
  /* Only a site that can run SQL offers these, so the page is given one as such a site would. */
  const column = { name: 'station_code', label: 'Station', type: 'string' };
  const plain = {
    table: 'observations',
    title: 'Watershed observations',
    binding: { datasetId: 'a', versionId: 'b', representationId: 'c' },
    counts: [column],
    amounts: [],
    texts: [column],
    shown: ['station_code'],
  };
  await page.route('**/ask?**', async (route) => {
    const response = await route.fetch();
    const given = `"plain":${JSON.stringify(packed(plain))},`.replaceAll('"', '&quot;');
    const body = (await response.text()).replace('&quot;questions&quot;:', `${given}$&`);
    await route.fulfill({ response, body });
  });
  await page.goto(`/ask?${observations}`);
  await page.getByRole('button', { name: 'Which rows mention a word?' }).focus();
  await page.keyboard.press('Enter');
  await expect(heading(page)).toBeFocused();
  await expect(heading(page)).toContainText('Which rows mention a word?');
  await expect(page).toHaveTitle(`Which rows mention a word? · Watershed observations${site}`);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('textbox', { name: 'Word to look for' })).toBeFocused();
});

test('trying a question again never loses the keyboard', async ({ page }) => {
  let busy = true;
  await page.route('**/api/query', (route) =>
    busy
      ? route.fulfill({ status: 503, json: { error: { code: 'server_busy', message: 'busy' } } })
      : route.continue(),
  );
  await page.goto(`/ask?${observations}&with.minimum_concentration=0.5`);
  const answer = page.getByRole('region', { name: 'Answer', exact: true });
  const again = answer.getByRole('button', { name: 'Try again' });
  await again.focus();
  busy = false;
  await page.keyboard.press('Enter');
  await expect(answer).toContainText(/\d+ rows?/);
  await expect.poll(() => lost(page)).toBe(false);
  expect(await answer.evaluate((box) => box.contains(document.activeElement))).toBe(true);
});

test('a looked-up value names the tab, and clearing it keeps the place', async ({ page }) => {
  await page.goto(`/table?${observations}&find=station_code&is=ALDER`);
  await expect(page).toHaveTitle(/^Rows of .+ where .+ is exactly “ALDER” · /);
  const clear = page.getByRole('button', { name: 'Clear filters' });
  await clear.focus();
  await page.keyboard.press('Enter');
  await expect(clear).toHaveCount(0);
  await expect(page).toHaveTitle(/^Rows of [^“]+ · DDK/);
  await expect(page.locator('tbody tr').first()).toBeVisible();
  await expect.poll(() => lost(page)).toBe(false);
});

test('a followed row names the tab', async ({ page }) => {
  const row = encodeURIComponent('{"station_code":"ALDER"}');
  await page.goto(`/follow?${observations}&row=${row}`);
  const panes = page.locator('.pane');
  const next = panes.first().locator('.pane-list button[aria-pressed], .pane-list li button');
  await next.first().focus();
  const title = await page.title();
  expect(title).toMatch(/: follow a row of /);
  await page.keyboard.press('Enter');
  await expect(panes).toHaveCount(2);
  await expect(panes.last().getByRole('heading', { level: 2 })).toBeFocused();
  await expect(page).not.toHaveTitle(title);
  await expect(page).toHaveTitle(/: follow a row of /);
});

test('a reader who clicks away or reads on is never pulled back', async ({ page }) => {
  await page.goto('/find?q=water+zebra');
  await page.getByRole('button', { name: /^water \(\d+\)$/ }).focus();
  await page.locator('main').click({ position: { x: 2, y: 2 } });
  expect(await lost(page)).toBe(true);
  await page.evaluate(() => document.querySelector('.outcome')?.remove());
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done))));
  expect(await lost(page)).toBe(true);
});

test('an arrow at the end of its table keeps the keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`/table?${observations}`);
  const later = page.getByRole('button', { name: 'Later columns' });
  await later.focus();
  for (let press = 0; press < 12; press += 1) {
    if ((await later.getAttribute('aria-disabled')) === 'true') break;
    const said = await page.locator('.side-says p').textContent();
    await page.keyboard.press('Enter');
    await expect(page.locator('.side-says p')).not.toHaveText(said!);
  }
  await expect(later).toBeDisabled();
  await expect(later).toBeFocused();
});
