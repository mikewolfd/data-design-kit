/** One kind of thing across every catalog here: who writes it which way, and what ties the ways together. */
import type { Ask, Between, OneThing } from '../../../style-guide/src/data/one-thing';
import { trail } from '../../../style-guide/src/data/graph';
import { listKey, type Atlas, type StatedJoin } from './compact';
import { trailHref } from './follow';
import { datasetHref, placeOf, screenHref } from './links';
import type { ListPick, QuestionPick, ThingPick } from './picks';

const holds = (join: StatedJoin, { id, columns }: ListPick) => {
  const list = listKey(id, columns);
  return listKey(join.from, join.fromColumns) === list || listKey(join.to, join.toColumns) === list;
};

/** The lists of one way, and every dataset whose publisher links it to one of them. */
function usersOf(atlas: Atlas, lists: ListPick[]): string[] {
  const here = lists.filter(({ id }) => atlas.entries.has(id));
  const linked = atlas.joins.flatMap((join) =>
    here.some((list) => holds(join, list)) ? [join.from, join.to] : [],
  );
  return [...new Set([...here.map(({ id }) => id), ...linked])];
}

/** The things that have a list on this site, in the order they were chosen. */
export const thingsHere = (atlas: Atlas): ThingPick[] =>
  atlas.picks.things.filter(({ ways }) => ways.some(({ lists }) => usersOf(atlas, lists).length));

/** The things one dataset helps to connect, so that each is found from its page too. */
export const thingsOf = (atlas: Atlas, id: string): ThingPick[] =>
  thingsHere(atlas).filter(({ ways }) =>
    ways.some(({ lists }) => usersOf(atlas, lists).includes(id)),
  );

export const thingHref = (id: string): string =>
  `/connections?${new URLSearchParams({ thing: id })}`;

/** The links inside one catalog that lead from one way to the next. A thing is only joined where they are stated. */
function betweenOf(
  atlas: Atlas,
  from: ListPick[],
  to: ListPick[],
  { catalog, how }: ThingPick['between'][number],
): Between {
  const by = atlas.catalogs.find(({ id }) => id === catalog)?.title ?? '';
  const inside = atlas.joins.filter((join) =>
    [join.from, join.to].every((id) => placeOf(id).catalog === catalog),
  );
  const ends = from.flatMap((one) => to.map((other) => [one.id, other.id] as const));
  const routes = ends.flatMap(([one, other]) => {
    const route = one === other ? null : trail(inside, one, other);
    return route ? [route] : [];
  });
  const [route] = routes.sort((a, b) => a.length - b.length);
  const steps = (route ?? []).slice(1).map(({ id, via }, at) => {
    const before = route![at]!.id;
    const join = inside.find(
      ({ from: one, to: other }) =>
        (one === before && other === id) || (one === id && other === before),
    )!;
    return {
      says: `${atlas.entries.get(before)!.title} connects to ${atlas.entries.get(id)!.title}, by ${join.thing}`,
      columns: `${via!.mine.join(' + ')} = ${via!.theirs.join(' + ')}`,
      measured: join.measured ? `${join.measured}.` : 'How many rows match has not been measured.',
    };
  });
  return { by, how, steps };
}

/** Where a question's answer opens: its SQL on the Ask page, or the rows that lead from one catalog to the next. */
function answerOf(question: QuestionPick): Ask['open'] {
  if ('trail' in question)
    return {
      href: trailHref(
        question.trail.map(({ catalog, dataset, row }) => ({
          place: { catalog, dataset },
          where: row,
        })),
      ),
      label: 'Follow the rows',
    };
  if (!('sql' in question)) return undefined;
  const places = question.uses.map(({ id }) => placeOf(id));
  /* The page may open its first table under a name from its publisher's own question, so every table is asked for. */
  const tables = new URLSearchParams(places.map(({ dataset }) => ['table', dataset]));
  return {
    href: `${screenHref('ask', places[0]!, { sql: question.sql })}&${tables}`,
    label: 'Get the answer',
  };
}

/** Why this site can't open an answer that its publishers' data does hold. */
function cannot(atlas: Atlas, question: QuestionPick): string | undefined {
  const places = question.uses.map(({ id }) => ({ id, catalog: placeOf(id).catalog }));
  if (places.some(({ id }) => !atlas.entries.get(id)?.rows))
    return 'This site can’t open all the rows it needs.';
  const runs = (id: string) => atlas.catalogs.find((catalog) => catalog.id === id)?.sql;
  return 'sql' in question && !places.every(({ catalog }) => runs(catalog))
    ? 'This site can’t work out answers from this catalog.'
    : undefined;
}

function askOf(atlas: Atlas, thing: ThingPick, question: QuestionPick): Ask[] {
  const entries = question.uses.flatMap(({ id }) => atlas.entries.get(id) ?? []);
  /* A catalog that did not answer is named on the page. A question about it could not be opened. */
  if (entries.length < question.uses.length) return [];
  const ties = thing.between.map(({ catalog }) => catalog);
  const by = question.uses.findIndex(({ id }) => ties.includes(placeOf(id).catalog));
  const waits = 'waits' in question ? question.waits : cannot(atlas, question);
  const open = waits ? undefined : answerOf(question);
  return [
    {
      asks: question.asks,
      steps: question.uses.map(({ does }, at) => ({ who: entries[at]!.publisher, does })),
      care: question.care,
      ...(by >= 0 ? { by: entries[by]!.publisher } : {}),
      ...(open ? { open } : {}),
      ...(waits ? { waits } : {}),
    },
  ];
}

export function oneThing(atlas: Atlas, thing: ThingPick): OneThing {
  const { id, name, head, says, care } = thing;
  return {
    id,
    name,
    head,
    says,
    care,
    ways: thing.ways.map(({ example, kind, lists }) => {
      const who = new Map<string, { title: string; href: string }[]>();
      for (const key of usersOf(atlas, lists)) {
        const { publisher, title } = atlas.entries.get(key)!;
        who.set(publisher, [...(who.get(publisher) ?? []), { title, href: datasetHref(key) }]);
      }
      return {
        example,
        kind,
        who: [...who].map(([publisher, datasets]) => ({
          publisher,
          datasets: datasets.sort((a, b) => a.title.localeCompare(b.title)),
        })),
      };
    }),
    between: thing.between.map((step, at) =>
      betweenOf(atlas, thing.ways[at]!.lists, thing.ways[at + 1]!.lists, step),
    ),
    asks: atlas.picks.questions
      .filter((question) => question.thing === id)
      .flatMap((question) => askOf(atlas, thing, question)),
  };
}
