import type { Join } from './types';

export type Stop = { id: string; via?: { mine: string[]; theirs: string[]; list: string; listColumns: string[] } };

function neighbours(joins: Join[], id: string) {
  return joins.flatMap((join) =>
    join.from === id
      ? [{ id: join.to, mine: join.fromColumns, theirs: join.toColumns, list: join.to, listColumns: join.toColumns }]
      : join.to === id
        ? [{ id: join.from, mine: join.toColumns, theirs: join.fromColumns, list: join.to, listColumns: join.toColumns }]
        : [],
  );
}

/** The fewest published joins between two datasets, or null when none lead there. */
export function trail(joins: Join[], from: string, to: string): Stop[] | null {
  const seen = new Map<string, Stop[]>([[from, [{ id: from }]]]);
  const queue = [from];
  while (queue.length) {
    const here = queue.shift() as string;
    const path = seen.get(here) as Stop[];
    if (here === to) return path;
    for (const next of neighbours(joins, here)) {
      if (seen.has(next.id)) continue;
      seen.set(next.id, [...path, { id: next.id, via: { mine: next.mine, theirs: next.theirs, list: next.list, listColumns: next.listColumns } }]);
      queue.push(next.id);
    }
  }
  return null;
}

/** Everything reachable, with its distance in joins. */
export function reach(joins: Join[], from: string): Map<string, number> {
  const seen = new Map([[from, 0]]);
  const queue = [from];
  while (queue.length) {
    const here = queue.shift() as string;
    for (const next of neighbours(joins, here))
      if (!seen.has(next.id)) {
        seen.set(next.id, (seen.get(here) ?? 0) + 1);
        queue.push(next.id);
      }
  }
  seen.delete(from);
  return seen;
}

export type Branch = { ways: string[][]; hub: string; hubColumns: string[]; others: string[] };

/** What a dataset shares, who keeps the list of each shared thing, and who else uses that list. */
export function branches(joins: Join[], id: string): Branch[] {
  const own = new Map<string, Join[]>();
  for (const join of joins.filter((item) => item.from === id && item.to !== id)) {
    const key = `${join.to}|${join.toColumns.join()}`;
    own.set(key, [...(own.get(key) ?? []), join]);
  }
  const out = [...own.values()].map(([join, ...rest]) => ({ ...(join as Join), rest })).map((join) => ({
    ways: [join.fromColumns, ...join.rest.map((other) => other.fromColumns)],
    hub: join.to,
    hubColumns: join.toColumns,
    others: [...new Set(joins.filter((other) => other.to === join.to && other.from !== id && other.toColumns.join() === join.toColumns.join()).map((other) => other.from))],
  }));
  const incoming = new Map<string, Branch>();
  for (const join of joins.filter((item) => item.to === id)) {
    const key = join.toColumns.join();
    const branch = incoming.get(key) ?? { ways: [join.toColumns], hub: id, hubColumns: join.toColumns, others: [] };
    if (!branch.others.includes(join.from)) branch.others.push(join.from);
    incoming.set(key, branch);
  }
  return [...incoming.values(), ...out].sort((a, b) => Number(b.hub === id) - Number(a.hub === id) || b.others.length - a.others.length);
}
