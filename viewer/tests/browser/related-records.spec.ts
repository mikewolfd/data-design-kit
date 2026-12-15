import { test, expect } from '@playwright/test';

test('a measurement opens its station and matching measurements in the same release', async ({
  page,
}) => {
  await page.goto('/?catalog=watershed&dataset=observations&tab=Data');
  await page.getByRole('button', { name: 'Inspect record 01', exact: true }).click();
  const inspector = page.getByRole('region', { name: 'Record detail', exact: true });
  await inspector.getByText('Related records', { exact: true }).click();
  const links = inspector.locator('details.record-links');
  await links.getByRole('button', { name: /Forward · station_code → code/ }).click();
  await expect(links.getByRole('heading', { name: /station/i })).toBeVisible();
  await links.getByRole('button', { name: /Reverse · code → station_code/ }).click();
  await expect(links.getByRole('heading', { name: /observations/i })).toBeVisible();
  await links.getByRole('button', { name: /Back to .*station/i }).click();
  await expect(links.getByRole('heading', { name: /station/i })).toBeVisible();
  await inspector.getByRole('button', { name: 'Next record', exact: true }).click();
  await expect(inspector.locator('details.record-links[open]')).toHaveCount(0);
});
