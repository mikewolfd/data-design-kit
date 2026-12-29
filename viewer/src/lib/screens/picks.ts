/** The tables a published list chooses to show first. A site without such a list chooses by its catalogs' own facts. */
import { isObject } from '../../domain/exact';
import type { Lead } from './compact';
import type { Row, Told } from './rows';

/** A table to offer, with what it holds in plain words. */
export type TablePick = { id: string; holds: string };
/** A table that takes in every subject. `column` holds a title in plain words. */
export type SubjectPick = TablePick & { column: string };
/** A question answered from several tables, one step each, with the rows that show it. */
export type Worked = {
  asks: string;
  /** The same question about the reader's own case. */
  own: string;
  /** When the answers were read. */
  read: string;
  /** Optional button label for copying `own` into an AI assistant. */
  tryLabel?: string;
  /** What the example can't settle for every reader. */
  note?: string;
  steps: {
    id: string;
    column: string;
    value: string;
    link: string;
    finds: string;
    source: string;
    /** The values that name the one row that shows it. Without them the link lists every row with `value`. */
    row?: Row;
    /** The words in that row to open at. */
    mark?: string;
  }[];
};
/** A row whose links are worth following, and the words that invite someone to. */
export type FollowPick = { id: string; row: Row; says: string };
export type Picks = {
  /** Optional site-specific subject summary shown under the front page headline. */
  lead?: string;
  /** The front page opens on the first of these that is here. */
  charts: Lead[];
  tables: TablePick[];
  /** Where to look for a subject that no table is about. */
  subjects: SubjectPick[];
  questions: Worked[];
  /** The first of these that is here starts a trail from table to table. */
  follows: FollowPick[];
};

export const noPicks: Picks = { charts: [], tables: [], subjects: [], questions: [], follows: [] };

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

/** The values that name one row, written as an address can carry them. */
function rowOf(value: unknown): Row | undefined {
  if (!isObject(value)) return undefined;
  const entries = Object.entries(value);
  return entries.length > 0 &&
    entries.length <= 12 &&
    entries.every(([name, held]) => text(name) && (text(held) || Number.isSafeInteger(held)))
    ? (Object.fromEntries(entries) as Row)
    : undefined;
}

function followed(pick: unknown): FollowPick | undefined {
  if (!isObject(pick) || !text(pick.catalog) || !text(pick.dataset) || !text(pick.says))
    return undefined;
  const row = rowOf(pick.row);
  return row && { id: `${pick.catalog}/${pick.dataset}`, row, says: pick.says };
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

/** All of it or nothing: part of an answer misleads. */
function worked(pick: unknown): Worked | undefined {
  if (!isObject(pick) || !text(pick.asks) || !text(pick.own) || !text(pick.read)) return undefined;
  if (pick.tryLabel !== undefined && !text(pick.tryLabel)) return undefined;
  if (pick.note !== undefined && !text(pick.note)) return undefined;
  if (!Array.isArray(pick.steps)) return undefined;
  const steps = listOf(pick.steps, (step) =>
    isObject(step) &&
    text(step.catalog) &&
    text(step.dataset) &&
    text(step.column) &&
    text(step.value) &&
    text(step.link) &&
    text(step.finds) &&
    text(step.source) &&
    (step.row === undefined || rowOf(step.row)) &&
    (step.mark === undefined || (text(step.mark) && step.row !== undefined))
      ? {
          id: `${step.catalog}/${step.dataset}`,
          column: step.column,
          value: step.value,
          link: step.link,
          finds: step.finds,
          source: step.source,
          ...(step.row === undefined ? {} : { row: rowOf(step.row)! }),
          ...(text(step.mark) ? { mark: step.mark } : {}),
        }
      : undefined,
  );
  return new Set(steps.map((step) => step.id)).size > 1 && steps.length === pick.steps.length
    ? {
        asks: pick.asks,
        own: pick.own,
        read: pick.read,
        ...(text(pick.tryLabel) ? { tryLabel: pick.tryLabel } : {}),
        ...(text(pick.note) ? { note: pick.note } : {}),
        steps,
      }
    : undefined;
}

/** The first worked question whose tables are present with rows, not kept, and expose every step column. */
export function workedHere(
  questions: readonly Worked[],
  entries: ReadonlyMap<string, { rows: boolean; kept: boolean; columns: readonly string[] }>,
): Worked | undefined {
  return questions.find(({ steps }) =>
    steps.every(({ id, column, row }) => {
      const entry = entries.get(id);
      return Boolean(
        entry?.rows &&
        !entry.kept &&
        [column, ...Object.keys(row ?? {})].every((name) => entry.columns.includes(name)),
      );
    }),
  );
}

/** The first row to follow whose table is public, not kept, has rows, and has every column that names it. */
export const followHere = (
  follows: readonly FollowPick[],
  entries: ReadonlyMap<string, { rows: boolean; kept: boolean; columns: readonly string[] }>,
): FollowPick | undefined =>
  follows.find(({ id, row }) => {
    const entry = entries.get(id);
    return (
      entry?.rows && !entry.kept && Object.keys(row).every((name) => entry.columns.includes(name))
    );
  });

/** Reads the `picks` of a published list. One that can't be read is left out, because a page works without it. */
export function readPicks(raw: unknown): Picks {
  if (!isObject(raw)) return noPicks;
  return {
    ...(text(raw.lead) ? { lead: raw.lead } : {}),
    charts: listOf(raw.openingCharts, chart),
    tables: listOf(raw.tablesToOpen, table),
    subjects: listOf(raw.everySubject, subject),
    questions: listOf(raw.questions, worked),
    follows: listOf(raw.rowsToFollow, followed),
  };
}
