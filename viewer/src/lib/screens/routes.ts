/** The route Connections opens on. */
import { ways, type Stop } from '../../../style-guide/src/data/graph';
import type { Atlas } from './compact';
import { namedForComputers } from './names';

/* One step is a link the page already lists, and three are hard to follow, so two show best what a route is. */
const lengths = [2, 3, 1];

/** Where to go from a dataset, to show how one gets from data to other data: near, and about something else. */
export function firstRoute(
  { joins, entries }: Pick<Atlas, 'joins' | 'entries'>,
  from: string,
): string | undefined {
  const told = (path: Stop[]) => {
    const stops = path.map(({ id }) => entries.get(id));
    const end = stops.at(-1);
    const things = path.flatMap(({ via }) =>
      via ? [`${via.list} ${via.listColumns.join()}`] : [],
    );
    return [
      !end || namedForComputers(end),
      /* A table that only ties IDs together is a way to somewhere, and nobody's destination. */
      !end || !!end.linking,
      new Set(stops.map((stop) => stop?.title)).size < stops.length,
      lengths.indexOf(path.length - 1),
      new Set(things).size < things.length,
      -(end?.joins ?? 0),
    ].map(Number);
  };
  const routes = [...ways(joins, from).values()]
    .filter((path) => lengths.includes(path.length - 1))
    .map((path) => ({ to: path.at(-1)!.id, order: told(path) }));
  routes.sort(
    (a, b) => a.order.map((value, at) => value - b.order[at]!).find((gap) => gap !== 0) ?? 0,
  );
  return routes[0]?.to;
}
