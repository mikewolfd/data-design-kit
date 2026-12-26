/** The tables a published list chooses to show first. A site without such a list chooses by its catalogs' own facts. */
import { isObject } from '../../domain/exact';
import type { Lead } from './compact';
import type { Told } from './rows';

/** A table to offer, with what it holds in plain words. */
export type TablePick = { id: string; holds: string };
/** A table that takes in every subject. `column` holds a title in plain words. */
export type SubjectPick = TablePick & { column: string };
export type Picks = {
  /** The front page opens on the first of these that is here. */
  charts: Lead[];
  tables: TablePick[];
  /** Where to look for a subject that no table is about. */
  subjects: SubjectPick[];
};

export const noPicks: Picks = { charts: [], tables: [], subjects: [] };

const most = 24;
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= 200;
const texts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= most && value.every(text);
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

/** Reads the `picks` of a published list. One that can't be read is left out, because a page works without it. */
export function readPicks(raw: unknown): Picks {
  if (!isObject(raw)) return noPicks;
  return {
    charts: listOf(raw.openingCharts, chart),
    tables: listOf(raw.tablesToOpen, table),
    subjects: listOf(raw.everySubject, subject),
  };
}
