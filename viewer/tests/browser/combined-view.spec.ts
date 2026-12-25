import { test, expect, type Page } from '@playwright/test';

/** One example station renamed as a proceeding, with three pages of made-up filings. */
async function withFilings(page: Page) {
  const calls: URLSearchParams[] = [];
  await page.route('**/api/read', async (route) => {
    const response = await route.fetch();
    const result = await response.json();
    result.rows[0].name = '26-131';
    await route.fulfill({ response, json: result });
  });
  await page.route('**/api/relationships?**', (route) =>
    route.fulfill({
      json: {
        links: [],
        incomplete: false,
        views: [
          {
            id: 'filings',
            from: 'name',
            words: { group: 'proceeding', record: 'filing', records: 'filings', at: 'at the FCC' },
            columns: { id: 'id_submission', date: 'date_received', kind: 'submission_type' },
            link: 'https://www.fcc.gov/ecfs/filing/{id}',
          },
        ],
      },
    }),
  );
  await page.route('**/api/combined-view?**', (route) => {
    const params = new URL(route.request().url()).searchParams;
    calls.push(params);
    const offset = Number(params.get('offset'));
    const rows = Array.from({ length: offset === 20 ? 1 : 10 }, (_, i) => ({
      id_submission: String(100 + offset + i),
      date_received: '2026-12-03T11:12:13.000Z',
      submission_type: 'COMMENT',
      spicygov_row: null,
      spicyregs_row: i,
      note: offset ? 'Sources list different proceedings' : null,
    }));
    return route.fulfill({
      json: {
        version: 'same',
        total: 21,
        offset,
        nextOffset: offset === 20 ? null : offset + 10,
        rows,
      },
    });
  });
  return calls;
}

test('a list from a combined view keeps its group and version when paging', async ({ page }) => {
  const calls = await withFilings(page);
  const row = encodeURIComponent('{"code":"ALDER"}');
  await page.goto(`/follow?catalog=watershed&dataset=stations&row=${row}`);
  await expect(page.getByRole('heading', { name: '21 filings at the FCC' })).toBeVisible();
  await expect(page.getByRole('link', { name: /^COMMENT,/ })).toHaveCount(10);
  await expect(page.getByRole('link', { name: /^COMMENT,/ }).first()).toHaveAttribute(
    'href',
    'https://www.fcc.gov/ecfs/filing/100',
  );
  const more = page.getByRole('button', { name: 'Show more' });
  await more.click();
  await expect(page.getByRole('link', { name: /^COMMENT,/ })).toHaveCount(20);
  await more.click();
  await expect(page.getByRole('link', { name: /^COMMENT,/ })).toHaveCount(21);
  await expect(more).toHaveCount(0);
  await expect(page.getByText('Sources list different proceedings').first()).toBeVisible();
  expect(calls.map((call) => call.get('offset'))).toEqual(['0', '10', '20']);
  expect(new Set(calls.map((call) => call.get('key')))).toEqual(new Set(['26-131']));
  expect(calls.slice(1).map((call) => call.get('version'))).toEqual(['same', 'same']);
});

test('the page of one row shows the list from a combined view too', async ({ page }) => {
  const calls = await withFilings(page);
  const row = encodeURIComponent('{"code":"ALDER"}');
  await page.goto(`/table?catalog=watershed&dataset=stations&row=${row}`);
  await expect(page.getByRole('heading', { name: '21 filings at the FCC' })).toBeVisible();
  await expect(page.getByText('No stated link leads from this row')).toHaveCount(0);
  await page.getByRole('button', { name: 'Show more' }).click();
  await expect(page.getByRole('link', { name: /^COMMENT,/ })).toHaveCount(20);
  expect(calls.map((call) => call.get('offset'))).toEqual(['0', '10']);
});
