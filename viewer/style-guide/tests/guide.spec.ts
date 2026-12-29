import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext } from '@playwright/test';

const pages = [
  'index', 'home', 'search', 'search-none', 'search-unfinished', 'search-long', 'dataset', 'dataset-bills', 'dataset-plain', 'dataset-undescribed',
  'dataset-long-title', 'dataset-wide', 'dataset-generators', 'table', 'table-wide', 'table-amounts', 'connections', 'connections-source', 'sources', 'sources-checked',
  'whole', 'ask', 'ask-saved', 'follow', 'changes', 'dataset-matches', 'search-id', 'search-rows',
  'ask-tables', 'ask-guide', 'sources-gaps', 'states', 'parts', 'made', 'dataset-model', 'connections-model', 'search-made', 'search-supporting', 'sources-inputs', 'add-data', 'how-it-works',
];
/** Pages open light, so a test of dark first asks for the device's setting. */
const followDevice = (context: BrowserContext) => context.addInitScript(() => localStorage.setItem('ddk-guide-mode', 'auto'));
const rules = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

for (const name of pages) {
  test(`${name} is accessible and never scrolls sideways`, async ({ browser }) => {
    for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark'], [320, 'light']] as const) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme, reducedMotion: 'reduce' });
      await followDevice(context);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(`/${name}.html`);
      await page.waitForLoadState('networkidle');
      expect(errors, 'script errors').toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `sideways scroll at ${width}`).toBeLessThanOrEqual(0);
      const found = await new AxeBuilder({ page }).withTags(rules).analyze();
      expect(found.violations.map((item) => `${width} ${colorScheme} ${item.id}: ${item.nodes[0]?.html}`)).toEqual([]);
      await context.close();
    }
  });
}

test('every link between pages leads to a page and a section that exist', async ({ page, request }) => {
  const seen = new Set<string>();
  for (const name of pages) {
    await page.goto(`/${name}.html`);
    for (const href of await page.locator('a[href]').evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''))) if (!/^https?:/.test(href)) seen.add(href.startsWith('#') ? `${name}.html${href}` : href);
  }
  for (const href of seen) {
    const [file, id] = href.split('#');
    const response = await request.get(`/${file}`);
    expect(response.status(), href).toBe(200);
    if (id) expect(await response.text(), href).toContain(`id="${id}"`);
  }
});

test('nothing found and not finished never look alike', async ({ page }) => {
  await page.goto('/search-none.html');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('No dataset matches “bridge inspection bills”');
  await expect(page.locator('.looked .stop')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /again/ })).toHaveCount(0);

  await page.goto('/search-unfinished.html');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('We couldn’t finish looking for “bridge inspection bills”');
  await expect(page.locator('.looked .stop')).toHaveCount(1);
  await expect(page.getByText('No dataset matches')).toHaveCount(0);
  await page.getByRole('button', { name: 'Try Spicy Regs again' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('No dataset matches “bridge inspection bills”');
});

test('search from home finds datasets and results stay partial when a publisher is silent', async ({ page }) => {
  await page.goto('/home.html');
  await page.getByRole('searchbox', { name: 'Find data' }).fill('docket comments');
  await page.getByRole('button', { name: 'Find data' }).click();
  await expect(page).toHaveURL(/search\.html\?q=docket/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('for “docket comments”');
  await expect(page.locator('.answer').first()).toBeVisible();

  await page.route('**/catalog-spicy-regs.json', (route) => route.abort());
  await page.goto('/search.html?q=bills');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('so far');
});

test('the chart, its words and the table move together', async ({ page }) => {
  await page.goto('/dataset.html');
  await expect(page.locator('.readout')).toContainText('Follow H.R. 11270 through the data');
  await page.getByRole('button', { name: 'Newer vote' }).click();
  await expect(page.locator('.readout')).toContainText('Joseph Patrick Falvey');
  await expect(page.locator('.readout')).toContainText('names no bill');
  await expect(page.locator('tr[aria-current]')).toContainText('Joseph Patrick Falvey');
  const slider = page.getByRole('slider', { name: 'Choose a vote, oldest to newest' });
  await slider.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('.readout')).toContainText('H.R. 11270');
  await expect(slider).toHaveAttribute('aria-valuetext', /88 yes, 9 no/);
  await page.keyboard.press('End');
  await expect(page.getByRole('button', { name: 'Newer vote' })).toBeDisabled();
});

test('a dataset without rows leads with the best picture its metadata allows', async ({ page }) => {
  for (const [name, words] of [['bills', /Connects directly to \d+ other datasets/], ['generators', /Connects directly to/], ['wide', 'What the 700 column names begin with'], ['plain', 'What one row holds'], ['undescribed', 'The publisher has not listed the columns']] as const) {
    await page.goto(`/dataset-${name}.html`);
    await expect(page.locator('.picture')).toContainText(words);
    await expect(page.locator('.plot')).toHaveCount(0);
  }
});

test('filters count only the rows that were read', async ({ page }) => {
  await page.goto('/table.html');
  await page.getByRole('button', { name: /^80 to 100 yes votes/ }).click();
  await expect(page.locator('.status')).toContainText('Only where yes votes are 80 to 100');
  await expect(page.locator('.status')).toContainText('in the newest 132 from the Senate');
  await expect(page.locator('.status')).toContainText('30,606 other rows are not counted here');
  await page.locator('tbody .open').first().click();
  await expect(page.locator('.opened')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.locator('.status')).toContainText('Showing the newest 132');
});

test('each heading holds its own chart, and a phone reaches them all', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/table.html');
  await expect(page.locator('thead .shapes td')).toHaveCount(6);
  await expect(page.locator('tbody tr').first()).toBeInViewport();
  const result = page.getByRole('group', { name: 'Filter by result' }).getByRole('button').first();
  await result.click();
  await expect(result).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.status')).toContainText('Only where the result is');
  await result.click();
  await expect(page.locator('.status')).toContainText('Showing the newest 132');
});

test('700 columns can be searched, added and removed', async ({ page }) => {
  await page.goto('/table-wide.html');
  await page.getByRole('button', { name: 'Choose columns' }).click();
  await expect(page.getByRole('searchbox', { name: 'Find a column' })).toBeFocused();
  await page.getByRole('searchbox', { name: 'Find a column' }).fill('population density');
  await page.getByRole('checkbox', { name: 'Population density' }).check();
  await expect(page.locator('.chosen')).toContainText('Population density');
  await page.getByRole('button', { name: 'Remove Date' }).click();
  await expect(page.getByText('12 of 700 columns')).toBeVisible();
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('button', { name: 'Choose columns' })).toBeFocused();
});

test('a wide table opens with amounts, and its codes can be added from above it', async ({ page }) => {
  await page.goto('/table-amounts.html');
  const heads = page.locator('.chosen thead th');
  await expect(heads).toHaveCount(40);
  await expect(heads.first()).toHaveText('Account name');
  await expect(heads.last()).toHaveText('2020');
  await expect(page.locator('.chosen')).not.toContainText('Agency code');
  const link = page.getByRole('button', { name: 'Choose columns' });
  expect((await link.boundingBox())!.y).toBeLessThan((await page.locator('.chosen').boundingBox())!.y);
  await link.click();
  await page.getByRole('searchbox', { name: 'Find a column' }).fill('agency code');
  await page.getByRole('checkbox', { name: 'Agency code', exact: true }).check();
  await expect(heads).toHaveCount(41);
  await expect(heads.nth(1)).toContainText('Agency code');
  await page.getByRole('button', { name: 'Back to the first 40' }).click();
  await expect(heads).toHaveCount(40);
});

test('a trail crosses publishers, and says so when there is none', async ({ page }) => {
  await page.goto('/connections.html');
  await page.locator('#trail-to').scrollIntoViewIfNeeded();
  await page.locator('#trail-to').selectOption('congressional-tech/bills');
  await expect(page.getByText('You can get there in 2 steps')).toBeVisible();
  await page.locator('#trail-to').selectOption('hard-cases/penguins');
  await expect(page.getByText('No publisher has stated a way between these two.')).toBeVisible();
});

test('a publisher color that would be hard to read is refused', async ({ page }) => {
  await page.goto('/index.html');
  await page.locator('#theme-color').scrollIntoViewIfNeeded();
  await page.locator('#theme-color').fill('#fdf6e3');
  await expect(page.getByText('This color is refused.')).toBeVisible();
  await page.locator('#theme-color').fill('#0f5c4a');
  await expect(page.getByText('This color works.')).toBeVisible();
});

for (const theme of ['plum', 'harbor', 'newsprint']) for (const colorScheme of ['light', 'dark'] as const) {
  test(`the ${theme} theme is readable on every kind of screen, ${colorScheme}`, async ({ browser }) => {
    test.slow();
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' });
    await followDevice(context);
    const page = await context.newPage();
    for (const name of ['index', 'home', 'search', 'search-unfinished', 'dataset', 'dataset-wide', 'table', 'connections', 'sources', 'whole', 'ask', 'follow', 'changes', 'search-id', 'ask-tables', 'sources-gaps', 'states', 'parts']) {
      await page.goto(`/${name}.html?theme=${theme}`);
      await page.waitForLoadState('networkidle');
      const found = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
      expect(found.violations.flatMap((item) => item.nodes.map((node) => `${name}: ${node.html}`))).toEqual([]);
    }
    await context.close();
  });
}

test('a chosen theme follows the reader from screen to screen', async ({ page }) => {
  await page.goto('/index.html');
  await page.getByRole('button', { name: 'Use Harbor' }).click();
  await expect(page.getByRole('radio', { name: 'Harbor' })).toBeChecked();
  await page.goto('/dataset.html');
  await expect(page.locator('html')).toHaveAttribute('data-palette', 'harbor');
  await page.getByRole('radio', { name: 'Grove' }).check();
  await page.goto('/home.html');
  await expect(page.getByRole('radio', { name: 'Grove' })).toBeChecked();
});

test('pages open light on a device set to dark, in every theme, until the reader chooses otherwise', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
  const page = await context.newPage();
  const ground = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await page.goto('/index.html');
  await expect(page.locator('#themes').getByRole('radio', { name: 'Light' })).toBeChecked();
  await expect(page.locator('footer').getByRole('radio', { name: 'Light' })).toBeChecked();
  /* A page that embeds this one may say it is dark. It still opens light. */
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  expect(await ground()).toBe('rgb(255, 255, 255)');
  for (const [theme, color] of [['plum', 'rgb(255, 255, 255)'], ['harbor', 'rgb(255, 255, 255)'], ['grove', 'rgb(255, 255, 255)'], ['newsprint', 'rgb(251, 247, 238)']] as const) {
    await page.goto(`/dataset.html?theme=${theme}`);
    expect(await ground(), theme).toBe(color);
    expect((await new AxeBuilder({ page }).withRules(['color-contrast']).analyze()).violations, theme).toEqual([]);
  }
  await page.getByRole('radio', { name: 'Match my device' }).check();
  await page.goto('/dataset.html');
  expect(await ground()).toBe('rgb(14, 24, 20)');
  await context.close();
});

test('changing a question changes its answer, its SQL and its address', async ({ page }) => {
  await page.goto('/ask.html');
  await expect(page.getByText('9 senators, all Republicans')).toBeVisible();
  const before = await page.locator('pre').first().innerText();
  await page.locator('.ask-line select').first().selectOption('340');
  await expect(page.getByText('9 senators, all Republicans')).toHaveCount(0);
  expect(await page.locator('pre').first().innerText()).not.toBe(before);
  expect(new URL(page.url()).search).toContain('340');
  const said = await page.locator('.ask-table tbody tr').allInnerTexts();
  await page.reload();
  await expect(page.locator('.ask-table tbody tr')).toHaveCount(said.length);
});

test('a bill can be followed to a vote and on to a senator with the keyboard', async ({ page }) => {
  await page.goto('/follow.html?bill=hr11270');
  /* The page arrives showing its example. It is ready once the address's own trail, one bill, has replaced it. */
  await expect(page.getByText('4 votes read so far')).toHaveCount(0);
  await expect(page.getByText('3 votes on it')).toBeVisible();
  await page.getByRole('link', { name: /88 to 9/ }).or(page.getByRole('button', { name: /88 to 9/ })).first().press('Enter');
  await expect(page.getByText('Voted no: 9')).toBeVisible();
  await page.getByRole('link', { name: /Kennedy/ }).or(page.getByRole('button', { name: /Kennedy/ })).first().press('Enter');
  await expect(page.getByText('4 votes read so far')).toBeVisible();
  /* A copied link opens the same trail, and Back undoes one step. */
  await expect(page).toHaveURL(/trail=bill%3Ahr11270%2Cvote%3A317%2Csenator%3AS\d+/);
  const address = page.url();
  await page.goBack();
  await expect(page.locator('.pane')).toHaveCount(2);
  await page.goto('/home.html');
  await page.goto(address);
  await expect(page.locator('.pane')).toHaveCount(3);
  await expect(page.getByText('4 votes read so far')).toBeVisible();
  await page.goto(address.replace('317', '9999'));
  await expect(page.locator('.pane').first()).toContainText('H.R. 11270');
});

test('a bill number finds its rows and says which rows were not searched', async ({ page }) => {
  await page.goto('/search.html?q=hr%2011270');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('H.R. 11270');
  await expect(page.locator('main')).toContainText('don’t let this site search their rows');
});

test('pasted code is checked against the columns that left', async ({ page }) => {
  await page.goto('/changes.html');
  const box = page.getByRole('textbox', { name: /Your code/ });
  await box.scrollIntoViewIfNeeded();
  await box.fill('SELECT organization_norm FROM links');
  await expect(page.locator('.break-says')).toContainText('This will stop working');
  await box.fill('SELECT unrelated FROM elsewhere');
  await expect(page.locator('.break-says')).toContainText('None of this dataset’s column names appear');
});

test('each thing ticked leaves only datasets that carry them all', async ({ page }) => {
  await page.goto('/connections.html#both');
  const box = page.getByRole('checkbox', { name: /^Meeting/ });
  await box.scrollIntoViewIfNeeded();
  await expect(page.locator('.both-says')).toContainText('5 datasets');
  await box.check();
  await expect(page.locator('.both-says')).toContainText('1 dataset ');
  const address = page.url();
  await page.goto('/home.html');
  await page.goto(address);
  await expect(page.getByRole('checkbox', { name: /^Meeting/ })).toBeChecked();
  await expect(page.locator('.both-says')).toContainText('1 dataset ');
});

test('adding a table writes its join, and edited SQL is left alone', async ({ page }) => {
  await page.goto('/ask-tables.html');
  const sql = page.getByRole('textbox', { name: 'SQL across these tables' });
  await page.getByRole('button', { name: 'Run it' }).click();
  await expect(page.getByRole('region', { name: 'Answer', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Add another table' }).click();
  await page.getByRole('searchbox', { name: 'Find a table' }).fill('congressional bills');
  await page.getByRole('button', { name: 'Add Congressional bills' }).click();
  await expect(sql).toHaveValue(/JOIN congress_bills ON congress_bills\.bill_id = roll_call_votes\.bill_id\nGROUP BY/);
  await expect(page.getByText('You have changed the SQL since this answer.')).toBeVisible();
  await page.getByRole('button', { name: 'Run it' }).click();
  await expect(page.getByRole('alert')).toContainText('This guide can’t run changed SQL');
  await page.getByRole('button', { name: 'Start again' }).click();
  await expect(page.getByText('You have changed the SQL since this answer.')).toHaveCount(0);

  await sql.fill('SELECT mine FROM member_votes');
  await page.getByRole('button', { name: 'Add another table' }).click();
  await page.getByRole('searchbox', { name: 'Find a table' }).fill('congressional bills');
  await page.getByRole('button', { name: 'Add Congressional bills' }).click();
  await expect(sql).toHaveValue('SELECT mine FROM member_votes');
  await expect(page.getByText('To bring in Congressional bills, add this line')).toBeVisible();
});

test('a column goes into the SELECT list until someone chooses a place', async ({ page }) => {
  await page.goto('/ask-tables.html');
  const sql = page.getByRole('textbox', { name: 'SQL across these tables' });
  await page.getByRole('button', { name: 'Put member_key in the SQL' }).click();
  await expect(sql).toHaveValue(/^SELECT roll_call_votes\.vote_day,[^]* AS no,\n {7}member_votes\.member_key\nFROM member_votes/);
  await sql.click();
  await sql.press('Control+End');
  await sql.pressSequentially(', ');
  await page.getByRole('button', { name: 'Put vote_id in the SQL, already used' }).first().click();
  await expect(sql).toHaveValue(/, member_votes\.vote_id$/);
  await expect(sql).toBeFocused();
});

test('taking a table out never rewrites the SQL behind someone’s back', async ({ page }) => {
  await page.goto('/ask-tables.html');
  const sql = page.getByRole('textbox', { name: 'SQL across these tables' });
  const first = await sql.inputValue();
  const opener = page.getByRole('button', { name: 'Add another table' });
  const add = async () => {
    await opener.click();
    await page.getByRole('searchbox', { name: 'Find a table' }).fill('congressional bills');
    await page.getByRole('button', { name: 'Add Congressional bills' }).click();
  };
  const out = (name: string) => page.getByRole('region', { name, exact: true }).getByRole('button', { name: 'Take it out' }).click();

  /* A join this page wrote, and nothing else uses, goes with its table. */
  await add();
  await out('Congressional bills');
  await expect(sql).toHaveValue(first);
  await expect(opener).toBeFocused();

  /* A table the SQL still names leaves the SQL alone, and the page says so. What hung from it hangs from nothing. */
  await add();
  const joined = await sql.inputValue();
  await page.getByRole('region', { name: 'Tables in this SQL' }).or(page.getByRole('group', { name: 'Tables in this SQL' })).getByRole('button', { name: 'Take it out' }).first().click();
  await expect(sql).toHaveValue(joined);
  await expect(page.getByText(/The SQL still reads .*which isn’t one of the tables above/)).toBeVisible();
  await expect(page.getByText('no stated link')).toBeVisible();

  /* Edited SQL keeps its join. */
  await page.reload();
  await add();
  const edited = `${await sql.inputValue()}\nLIMIT 5`;
  await sql.fill(edited);
  await out('Congressional bills');
  await expect(sql).toHaveValue(edited);
  await expect(page.getByText(/The SQL still reads Congressional bills/)).toBeVisible();
});

test('a search opens the code list that has the word', async ({ page }) => {
  await page.goto('/parts.html');
  const part = page.locator('#codes');
  await part.getByRole('searchbox', { name: 'Find a column' }).fill('veto');
  await expect(part.getByText('In the data, but not in the list').first()).toBeVisible();
  await expect(part.locator('.codes > .on').first()).toContainText(/veto/i);
  await part.getByRole('searchbox', { name: 'Find a column' }).fill('zzzz');
  await expect(part.getByText('We looked through every column name, description and listed value.')).toBeVisible();
});

test('a lookup finds an exact value, offers a near one, and admits what it did not read', async ({ page }) => {
  await page.goto('/table.html');
  await page.getByRole('button', { name: 'Look up a value' }).click();
  const form = page.getByRole('form', { name: 'Look up one value' });
  await form.getByLabel('Value').fill('H.R. 11270');
  await form.getByRole('button').click();
  await expect(page.locator('.status')).toContainText('3 votes where bill is exactly “H.R. 11270”');
  await form.getByLabel('Value').fill('hr 11270');
  await page.keyboard.press('Enter');
  await expect(page.locator('.outcome-stop')).toContainText('“hr 11270” isn’t in them');
  await expect(page.locator('.status')).toContainText('30,606 other rows were not looked at');
  await page.locator('.near button').first().click();
  await expect(page.locator('.status')).toContainText('3 votes');
  await form.getByLabel('Column').selectOption('yes');
  await form.getByLabel('Value').fill('many');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Yes votes holds whole numbers');
});

test('a table wider than a phone says which columns are in view, and reaches the rest', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/parts.html');
  const side = page.locator('.side');
  await side.scrollIntoViewIfNeeded();
  await expect(side.getByRole('status')).toContainText('of 8');
  await expect(side.locator('.side-more')).toHaveCount(1);
  const later = side.getByRole('button', { name: 'Later columns' });
  for (let at = 0; at < 8 && (await later.isEnabled()); at += 1) {
    const before = await side.getByRole('status').innerText();
    await later.click();
    await expect(side.getByRole('status')).not.toHaveText(before);
  }
  await expect(side.getByRole('status')).toContainText(/8 of 8/);
  await expect(side.locator('.side-more')).toHaveCount(0);
});

test('a dataset that uses a model says so before anything else', async ({ page }) => {
  await page.goto('/dataset-model.html');
  await expect(page.locator('.front .caution')).toContainText('Some or all values come from a computer model, not the original source');
  await page.goto('/search-made.html');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('3 datasets for “bill summaries”');
  const answers = page.locator('.answer');
  await expect(answers.filter({ hasText: 'CRS bill summaries (publisher)' })).toContainText('The original source’s own values');
  await expect(answers.filter({ hasText: 'CRS bill summaries (publisher)' }).locator('.made-warn')).toHaveCount(0);
  await expect(page.locator('.made-warn')).toHaveCount(2);
  await page.goto('/dataset-bills.html');
  await expect(page.locator('.front')).toContainText('The publisher hasn’t said who made these values');
});

test('records about other data wait below the results, and still count', async ({ page }) => {
  await page.goto('/search-supporting.html');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('3 datasets for “witness matches”');
  await expect(page.locator('.answer:visible')).toHaveCount(2);
  await expect(page.locator('.answer', { hasText: 'Reviewed witness and lobbyist matches' })).toBeVisible();
  await page.getByText('1 of the 3 shows how other data was collected or matched').click();
  await expect(page.locator('.answer:visible')).toHaveCount(3);
});

test('a source is only said to build a dataset when a record names it', async ({ page }) => {
  await page.goto('/connections-source.html');
  await expect(page.getByText('it may not have been used for this one').first()).toBeVisible();
  await expect(page.getByText(/built from it/)).toHaveCount(0);
  await page.goto('/dataset-generators.html');
  await expect(page.locator('.map path.loose').first()).toBeAttached();
});

test('the worked trail renders its distinct table count, source periods, and button label', async ({ page }) => {
  await page.goto('/home.html');
  const trail = page.locator('.trail');
  await expect(trail).toContainText('Three tables, read in December 2026');
  await expect(trail).toContainText('in the 119th Congress.');
  await expect(trail).not.toContainText('..');
  await expect(trail.getByRole('button', { name: 'Ask your AI about your own ZIP Code' })).toBeVisible();
});
