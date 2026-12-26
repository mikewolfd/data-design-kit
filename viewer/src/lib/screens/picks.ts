/** The tables a published list chooses to show first. A site without such a list chooses by its catalogs' own facts. */
import { isObject } from '../../domain/exact';
import type { Lead } from './compact';
import { keyOf } from './links';
import type { Told } from './rows';

/** A table to offer, with what it holds in plain words. */
export type TablePick = { id: string; holds: string };
/** A table that takes in every subject. `column` holds a title in plain words. */
export type SubjectPick = TablePick & { column: string };
/** The columns, together, that list the values of a way to write a thing. */
export type ListPick = { id: string; columns: string[] };
/** One kind of thing that catalogs write in their own ways. The catalogs' own links say which datasets use each. */
export type ThingPick = {
  id: string;
  name: string;
  head: string;
  says: string;
  ways: { example: string; kind: string; lists: ListPick[] }[];
  /** The catalog that ties each way to the next, and how it was established. */
  between: { catalog: string; how: string }[];
  care: string;
};
/** A question that a thing's connections answer, with one way to open the answer or what it still waits for. */
export type QuestionPick = {
  thing: string;
  asks: string;
  uses: { id: string; does: string }[];
  care: string;
} & (
  | { sql: string }
  | { trail: { catalog: string; dataset: string; row: Record<string, string> }[] }
  | { waits: string }
);
export type Picks = {
  /** The front page opens on the first of these that is here. */
  charts: Lead[];
  tables: TablePick[];
  /** Where to look for a subject that no table is about. */
  subjects: SubjectPick[];
  things: ThingPick[];
  questions: QuestionPick[];
};

export const noPicks: Picks = {
  charts: [],
  tables: [],
  subjects: [],
  things: [],
  questions: [],
};

const most = 24;
const text = (value: unknown, longest = 200): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= longest;
const texts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= most && value.every((item) => text(item));
function listOf<T>(value: unknown, read: (item: unknown) => T | undefined): T[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, most).flatMap((item) => read(item) ?? []);
}

function table(pick: unknown): TablePick | undefined {
  if (!isObject(pick) || !text(pick.catalog) || !text(pick.dataset) || !text(pick.holds))
    return undefined;
  return { id: `${pick.catalog}/${pick.dataset}`, holds: pick.holds };
}

function subject(pick: unknown): SubjectPick | undefined {
  const known = table(pick);
  return known && isObject(pick) && text(pick.column)
    ? { ...known, column: pick.column }
    : undefined;
}

function toldFrom(told: unknown): Told | undefined {
  if (!isObject(told) || !text(told.rows) || !texts(told.title)) return undefined;
  const explain = listOf(told.explain, (item) =>
    isObject(item) && text(item.column) && text(item.has) && text(item.says)
      ? { column: item.column, has: item.has, says: item.says }
      : undefined,
  );
  return {
    rows: told.rows,
    title: told.title,
    also: listOf(told.also, (item) =>
      isObject(item) && text(item.column)
        ? {
            column: item.column,
            ...(text(item.label) ? { label: item.label } : {}),
            ...(item.numbered === true ? { numbered: true } : {}),
          }
        : undefined,
    ),
    ...(explain.length ? { explain } : {}),
  };
}

function chart(pick: unknown): Lead | undefined {
  if (!isObject(pick) || !text(pick.catalog) || !text(pick.dataset)) return undefined;
  const told = toldFrom(pick.told);
  if (!told || !texts(pick.columns) || !pick.columns.length || !text(pick.newest)) return undefined;
  const { only } = pick;
  if (only !== undefined && !(isObject(only) && text(only.column) && text(only.value)))
    return undefined;
  const labels = isObject(pick.labels)
    ? Object.entries(pick.labels).flatMap(([name, label]) =>
        text(label) ? [[name, label] as const] : [],
      )
    : [];
  return {
    id: `${pick.catalog}/${pick.dataset}`,
    columns: pick.columns,
    newest: pick.newest,
    ...(only ? { only: { column: String(only.column), value: String(only.value) } } : {}),
    told,
    ...(labels.length ? { labels: Object.fromEntries(labels) } : {}),
  };
}

/** Every item read, or nothing. Half of a thing or a question would mislead. */
function allOf<T>(value: unknown, read: (item: unknown) => T | undefined): T[] | undefined {
  const items = listOf(value, read);
  return Array.isArray(value) && items.length === value.length ? items : undefined;
}

const placed = (item: unknown) =>
  isObject(item) && text(item.catalog) && text(item.dataset)
    ? { item, catalog: item.catalog, dataset: item.dataset }
    : undefined;

function thing(pick: unknown): ThingPick | undefined {
  if (!isObject(pick)) return undefined;
  const { id, name, head, says, care } = pick;
  if (!text(id) || !text(name) || !text(head) || !text(says) || !text(care)) return undefined;
  const ways = allOf(pick.ways, (way) => {
    if (!isObject(way) || !text(way.example) || !text(way.kind)) return undefined;
    const lists = allOf(way.lists, (list) => {
      const at = placed(list);
      return at && texts(at.item.columns) && at.item.columns.length
        ? { id: keyOf(at.catalog, at.dataset), columns: at.item.columns }
        : undefined;
    });
    return lists?.length ? { example: way.example, kind: way.kind, lists } : undefined;
  });
  const between = allOf(pick.between ?? [], (step) =>
    isObject(step) && text(step.catalog) && text(step.how)
      ? { catalog: step.catalog, how: step.how }
      : undefined,
  );
  return ways?.length && between?.length === ways.length - 1
    ? { id, name, head, says, ways, between, care }
    : undefined;
}

function question(pick: unknown): QuestionPick | undefined {
  if (!isObject(pick) || !text(pick.thing) || !text(pick.asks) || !text(pick.care))
    return undefined;
  const uses = allOf(pick.uses, (use) => {
    const at = placed(use);
    return at && text(at.item.does)
      ? { id: keyOf(at.catalog, at.dataset), does: at.item.does }
      : undefined;
  });
  if (!uses?.length) return undefined;
  const said = { thing: pick.thing, asks: pick.asks, uses, care: pick.care };
  if (text(pick.sql, 2000)) return { ...said, sql: pick.sql };
  const trail = allOf(pick.trail, (stop) => {
    const at = placed(stop);
    if (!at || !isObject(at.item.row)) return undefined;
    const row = Object.entries(at.item.row).flatMap(([name, value]) =>
      text(value) ? [[name, value] as const] : [],
    );
    return row.length
      ? { catalog: at.catalog, dataset: at.dataset, row: Object.fromEntries(row) }
      : undefined;
  });
  if (trail?.length) return { ...said, trail };
  return text(pick.waits) ? { ...said, waits: pick.waits } : undefined;
}

/** Reads the `picks` of a published list. One that can't be read is left out, because a page works without it. */
export function readPicks(raw: unknown): Picks {
  if (!isObject(raw)) return noPicks;
  return {
    charts: listOf(raw.openingCharts, chart),
    tables: listOf(raw.tablesToOpen, table),
    subjects: listOf(raw.everySubject, subject),
    things: listOf(raw.things, thing),
    questions: listOf(raw.questions, question),
  };
}
