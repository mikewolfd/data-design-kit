/**
 * Proposed rule I21 in docs/standards/information-architecture.md.
 * To drop the rule, delete this file.
 */
import { expect, test } from '@playwright/test';

type Relationship = { source: { dataset: string }; target: { dataset: string | null } };

for (const id of ['watershed', 'congress', 'spicy-regs'])
  test(`I21: each connection in ${id} is shown from both ends`, async ({ page, request }) => {
    const { catalog } = await (await request.get(`/api/catalogs/${id}`)).json();
    const stated = (catalog.relationships as Relationship[])
      .map((item) => [item.source.dataset, item.target.dataset] as [string, string | null])
      .filter(([from, to]) => to && from !== to) as [string, string][];
    expect(stated.length).toBeGreaterThan(0);

    const shown = new Map<string, Set<string | null>>();
    for (const dataset of new Set(stated.flat())) {
      await page.goto(`/connections?catalog=${id}&dataset=${dataset}`);
      const links = await page
        .locator('.web-lines > li a')
        .evaluateAll((items) =>
          items.map((item) =>
            new URL((item as HTMLAnchorElement).href).searchParams.get('dataset'),
          ),
        );
      shown.set(dataset, new Set(links));
    }
    const missing = stated.flatMap(([from, to]) => [
      ...(shown.get(from)!.has(to) ? [] : [`${from} does not show ${to}`]),
      ...(shown.get(to)!.has(from) ? [] : [`${to} does not show ${from}`]),
    ]);
    expect(missing).toEqual([]);
  });
