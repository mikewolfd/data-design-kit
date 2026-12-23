import { datasets, joins, catalogs, find } from './catalogs';
import { sharedThing } from './words';

/** Dataset pages that exist in this guide. Everything else is listed without a link instead of leading nowhere. */
export const links: Record<string, string> = {
  'spicy-regs/current-roll-call-votes': 'dataset.html',
  'spicy-regs/current-congress-bills': 'dataset-bills.html',
  'spicy-regs/current-org-committee-links': 'dataset-matches.html',
  'spicygov/bill-summaries': 'dataset-model.html',
  'hard-cases/ncei-0086075': 'dataset-undescribed.html',
  'hard-cases/ncei-0315508': 'dataset-long-title.html',
  'hard-cases/covid19': 'dataset-wide.html',
  'hard-cases/core-eia860-scd-generators': 'dataset-generators.html',
};

/** Shared things and the datasets that carry each. Lists that publishers link to each other count as one thing. */
export function sharedThings() {
  const key = (id: string, columns: string[]) => `${id}|${columns.join()}`;
  const root = new Map<string, string>();
  const top = (item: string): string => { const next = root.get(item); return next && next !== item ? top(next) : item; };
  const members = new Map<string, Set<string>>();
  const names = new Map<string, string>();
  for (const join of joins) {
    const hub = key(join.to, join.toColumns);
    names.set(hub, sharedThing(join.toColumns, find(join.to).title));
    if (!members.has(hub)) members.set(hub, new Set([join.to]));
    members.get(hub)?.add(join.from);
    const own = key(join.from, join.fromColumns);
    if (join.from.split('/')[0] !== join.to.split('/')[0]) root.set(own, hub);
  }
  const groups = new Map<string, { name: string; hub: string; datasets: Set<string> }>();
  for (const [hub, ids] of members) {
    const at = top(hub);
    const group = groups.get(at) ?? { name: names.get(at) ?? '', hub: at.split('|')[0] ?? '', datasets: new Set<string>() };
    ids.forEach((id) => group.datasets.add(id));
    groups.set(at, group);
  }
  const all = [...groups.values()].map((group) => ({ ...group, datasets: [...group.datasets] })).sort((a, b) => b.datasets.length - a.datasets.length);
  /* Two publishers can each keep a list of committees that nobody has linked. Say whose list it is. */
  const twice = new Set(all.map((thing) => thing.name).filter((name, at, names) => names.indexOf(name) !== at));
  return all.map((thing) => (twice.has(thing.name) ? { ...thing, whose: find(thing.hub).publisher } : { ...thing, whose: undefined }));
}

export const places = () => catalogs.map((catalog) => ({
  publisher: catalog.publisher,
  file: `catalog-${catalog.prefix}.json`,
  datasets: catalog.datasets.length,
}));

export const nameOf = (id: string) => { const { title, publisher } = find(id); return { id, title, publisher }; };
export const totals = { datasets: datasets.length, publishers: new Set(datasets.map((item) => item.publisher)).size };

/** The one dataset here whose rows can be searched. The note says how little that is, so silence is never read as a no. */
export const rowSearch = { dataset: 'Roll-call votes', href: 'table.html', file: 'rows-votes.json', note: `We looked inside the rows of one dataset, Roll-call votes, and only at its newest 132 Senate votes. The other ${datasets.length - 1} datasets don’t let this site search their rows.` };
