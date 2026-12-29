import type { Holds, Join } from './types';

export type Stop = { id: string; via?: { mine: string[]; theirs: string[]; list: string; listColumns: string[] } };

type Next = Stop & { needs: Holds[]; finds: Holds[] };
const everyRow = [{ from: [], to: [] }];

function neighbours(joins: Join[], id: string): Next[] {
  return joins.flatMap(({ from, to, fromColumns, toColumns, only = everyRow }) =>
    from === id
      ? only.map((rows) => ({ id: to, via: { mine: fromColumns, theirs: toColumns, list: to, listColumns: toColumns }, needs: rows.from, finds: rows.to }))
      : to === id
        ? only.map((rows) => ({ id: from, via: { mine: toColumns, theirs: fromColumns, list: to, listColumns: toColumns }, needs: rows.to, finds: rows.from }))
        : [],
  );
}

/** Whether one row can be all of this at once, such as a person and not also an agency. */
const agree = (one: Holds[], other: Holds[]) =>
  one.every(({ field, equals }) => other.every((item) => item.field !== field || item.equals === equals));

/**
 * The shortest way to each dataset. A step out of a dataset has to be about the rows that the step into it finds: one
 * list of ID numbers holds people and agencies, and nobody can go from a person to an agency through it.
 */
export function ways(joins: Join[], from: string): Map<string, Stop[]> {
  const found = new Map<string, Stop[]>([[from, [{ id: from }]]]);
  const seen = new Set<string>();
  const queue: { path: Stop[]; rows: Holds[] }[] = [{ path: [{ id: from }], rows: [] }];
  for (const { path, rows } of queue)
    for (const { needs, finds, ...stop } of neighbours(joins, path.at(-1)!.id)) {
      const key = JSON.stringify([stop.id, finds]);
      if (seen.has(key) || !agree(rows, needs) || path.some(({ id }) => id === stop.id)) continue;
      seen.add(key);
      const longer = [...path, stop];
      if (!found.has(stop.id)) found.set(stop.id, longer);
      queue.push({ path: longer, rows: finds });
    }
  return found;
}

/** The fewest published joins between two datasets, or null when none lead there. */
export const trail = (joins: Join[], from: string, to: string): Stop[] | null => ways(joins, from).get(to) ?? null;

/** Everything reachable, with its distance in joins. */
export function reach(joins: Join[], from: string): Map<string, number> {
  const steps = new Map([...ways(joins, from)].map(([id, path]) => [id, path.length - 1]));
  steps.delete(from);
  return steps;
}

export type Branch = { ways: string[][]; hub: string; hubColumns: string[]; others: string[] };

/** Whether two joins into one list can be about the same rows of it. */
const sameRows = ({ only: one = everyRow }: Join, { only: other = everyRow }: Join) =>
  one.some((mine) => other.some((theirs) => agree(mine.to, theirs.to)));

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
    others: [...new Set(joins.filter((other) => other.to === join.to && other.from !== id && other.toColumns.join() === join.toColumns.join() && [join, ...join.rest].some((mine) => sameRows(mine, other))).map((other) => other.from))],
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
