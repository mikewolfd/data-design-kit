import { test, expect } from '@playwright/test';

async function installClipboard(page: any, deny: boolean) {
  await page.addInitScript((shouldDeny: boolean) => {
    (window as any).__copiedLinks = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as any).__copiedLinks.push(text);
          if (shouldDeny) throw new Error('Clipboard denied');
        },
      },
    });
  }, deny);
}

test('UseInAI copies slim ?mode=ai link on desktop, resets after 2500ms, and mounts once per viewport', async ({
  page,
}) => {
  await page.clock.install();
  await installClipboard(page, false);
  await page.goto('/workbench?catalog=watershed');
  await expect(
    page.getByRole('heading', { name: 'Watershed observations', exact: true }),
  ).toBeVisible();

  // Dual mount: topbar button is visible on desktop; sidebar button is hidden.
  await expect(page.locator('.catalog-ai')).toHaveCount(2);
  await expect(page.locator('.sidebar-heading .catalog-ai button')).toBeHidden();
  const button = page.locator('.workspace-topbar .catalog-ai button');
  await expect(button).toBeVisible();
  await expect(button).toHaveText('Use in AI');

  await button.click();
  await expect(button).toHaveText('Link copied');
  const copied = await page.evaluate(() => (window as any).__copiedLinks);
  const expectedUrl = new URL('/api/catalogs/watershed?mode=ai', page.url()).href;
  expect(copied).toEqual([expectedUrl]);

  // Still copied before 2500ms, then resets to idle after 2500ms.
  await page.clock.runFor(2400);
  await expect(button).toHaveText('Link copied');
  await page.clock.runFor(200);
  await expect(button).toHaveText('Use in AI');
});

test('UseInAI shows manual fallback input when clipboard rejects and bounds it on mobile', async ({
  page,
}) => {
  // Desktop manual fallback and blur reset.
  await installClipboard(page, true);
  await page.goto('/workbench?catalog=watershed');
  const desktopButton = page.locator('.workspace-topbar .catalog-ai button');
  await expect(desktopButton).toBeVisible();
  await desktopButton.click();
  const desktopFallback = page.locator('.workspace-topbar .ai-link-fallback input');
  await expect(desktopFallback).toBeVisible();
  await expect(desktopFallback).toBeFocused();
  const expectedUrl = new URL('/api/catalogs/watershed?mode=ai', page.url()).href;
  await expect(desktopFallback).toHaveValue(expectedUrl);
  await desktopFallback.blur();
  await expect(desktopFallback).toHaveCount(0);

  // Mobile dual mount and bounded fallback width without horizontal overflow.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.locator('.sidebar-heading .catalog-ai button')).toBeVisible();
  await expect(page.locator('.workspace-topbar .catalog-ai button')).toBeHidden();
  await page.locator('.sidebar-heading .catalog-ai button').click();
  const mobileInput = page.locator('.sidebar-heading .ai-link-fallback input');
  await expect(mobileInput).toBeVisible();
  await expect(mobileInput).toHaveValue(expectedUrl);

  const metrics = await page.evaluate(() => {
    const input = document.querySelector('.sidebar-heading .ai-link-fallback input')!;
    const rect = input.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      viewportWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    };
  });
  expect(metrics.left).toBeGreaterThanOrEqual(0);
  expect(metrics.right).toBeLessThanOrEqual(metrics.viewportWidth);
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
});
