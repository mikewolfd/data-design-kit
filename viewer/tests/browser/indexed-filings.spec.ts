import { test, expect } from '@playwright/test';

test('an indexed list opens on demand and keeps the proceeding and version when paging', async ({
  page,
}) => {
  // Reuse the example inspector with a synthetic proceeding name and two pages.
  const calls: URLSearchParams[] = [];
  await page.route('**/api/read', async (route) => {
    const response = await route.fetch();
    const result = await response.json();
    result.rows[0].name = '26-131';
    await route.fulfill({ response, json: result });
  });
  await page.route('**/api/relationships?**', (route) =>
    route.fulfill({
      json: { links: [], incomplete: false, indexedFilings: true },
    }),
  );
  await page.route('**/api/fcc-filings?**', (route) => {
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
  await page.goto('/workbench?catalog=watershed&dataset=stations&tab=Data');
  await page
    .getByRole('button', { name: /Inspect record/ })
    .first()
    .click();
  const box = page.getByRole('region', { name: 'Record detail', exact: true });
  await box.getByText('Related records', { exact: true }).click();
  const filings = box.getByText('FCC filings for 26-131', { exact: true });
  await expect(filings).toBeVisible();
  expect(calls).toHaveLength(0);
  await filings.click();
  await expect(box.getByText('1–10 of 21')).toBeVisible();
  await expect(box.getByRole('link', { name: 'COMMENT 100' })).toHaveAttribute(
    'href',
    'https://www.fcc.gov/ecfs/filing/100',
  );
  const next = box.getByRole('button', { name: 'Next', exact: true });
  await next.click();
  await expect(box.getByText('11–20 of 21')).toBeVisible();
  await box.getByRole('button', { name: 'Last', exact: true }).click();
  await expect(box.getByText('21 of 21')).toBeVisible();
  await expect(next).toBeDisabled();
  await expect(box.getByText('Sources list different proceedings.')).toBeVisible();
  expect(calls[1].get('offset')).toBe('10');
  expect(calls[1].get('proceeding')).toBe('26-131');
  expect(calls[1].get('version')).toBe('same');
  await box.getByRole('button', { name: 'Previous', exact: true }).click();
  await expect(box.getByText('11–20 of 21')).toBeVisible();
  await box.getByRole('button', { name: 'First', exact: true }).click();
  await expect(box.getByText('1–10 of 21')).toBeVisible();
});
