/** Questions about a dataset: the ones its publisher wrote, and three plain ones for any table that takes SQL. */
import type {
  CatalogRecipe,
  CatalogSnapshot,
  CatalogVersion,
  ExactBinding,
  ExactValue,
} from '../../domain/types';
import { exactEqual } from '../../domain/exact';
import { publisherMetadata } from '../../features/publisher-metadata';
import { datasetRecordAccess, isRecordResource } from '../content';
import { jsonInput, objectOf, releaseFor, selectedVersion, versionsOf } from '../display';
import { findDataset, type DatasetView } from './dataset-view';
import { keyOf } from './links';
import { filesOf } from './open-files';
import { easyTexts } from './easy';
import { isHash, traceName } from './hashes';
import { columnsOf, columnWords, count, firstSentence, plainTitle, type Column } from './names';
import { blankWords, cell, drawnNumber, shownText, type Row } from './rows';
import { mentions } from './mentions';

/** One word or number left for the reader to choose. */
export type Blank = {
  name: string;
  label: string;
  type: 'string' | 'integer' | 'number' | 'boolean';
  says?: string;
  /** What the publisher suggests, so the question opens with an answer. */
  start: string;
  options?: string[];
  /** The table to look an ID up in, where the publisher suggests none and says nothing about it. */
  find?: { key: string; title: string };
  required: boolean;
};
export type Input = {
  name: string;
  key: string;
  title: string;
  version?: string;
  release?: string;
};
export type Question = {
  id: string;
  title: string;
  says?: string;
  /** What one row of the answer is. */
  row?: string;
  notes: string[];
  blanks: Blank[];
  inputs: Input[];
  path: string;
  /** Set when this site can work the answer out. */
  run?: { bindings: Record<string, ExactBinding>; releaseId?: string };
  /** The reader's own browser works it out, because this site's server can't. */
  here?: true;
  /** Why it can't, in plain words. */
  why?: string;
  none?: string;
};

const kinds = ['string', 'integer', 'number', 'boolean'] as const;
export const writtenValue = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : typeof objectOf(value).$number === 'string'
      ? String(objectOf(value).$number)
      : '';

function blanksOf(recipe: CatalogRecipe, given: Record<string, string>): Blank[] | undefined {
  const fields = objectOf(recipe.parameters.properties);
  const required = Array.isArray(recipe.parameters.required) ? recipe.parameters.required : [];
  const order = [...new Set([...(recipe.parameterOrder ?? []), ...Object.keys(fields)])];
  const blanks = order.map((name): Blank | undefined => {
    const field = objectOf(fields[name]);
    const type = kinds.find((kind) => kind === (field.type ?? 'string'));
    if (!type) return undefined;
    const examples = Array.isArray(field.examples) ? field.examples : [];
    const options = Array.isArray(field.enum) ? field.enum.map(writtenValue) : undefined;
    return {
      name,
      label: typeof field.title === 'string' ? field.title : columnWords(name),
      type,
      ...(typeof field.description === 'string' ? { says: field.description } : {}),
      start: given[name] ?? (writtenValue(field.default ?? examples[0]) || options?.[0] || ''),
      ...(options?.length ? { options } : {}),
      required: required.includes(name),
    };
  });
  return blanks.every((blank) => blank !== undefined) ? blanks : undefined;
}

/** Nobody knows an ID by heart, so an empty box for one names a table this question reads that lists it by name. */
function listing(
  snapshot: CatalogSnapshot,
  recipe: CatalogRecipe,
  { name, start, says, options }: Blank,
): Blank['find'] {
  if (start || says || options || !/(^|_)id$/i.test(name)) return undefined;
  const lists = Object.values(recipe.inputs).flatMap((input) => {
    const dataset = typeof input === 'string' ? findDataset(snapshot, input) : undefined;
    const columns = columnsOf(dataset && snapshot.definitions?.[dataset.alias]?.properties).map(
      (column) => column.name,
    );
    return dataset &&
      datasetRecordAccess(snapshot, dataset).state === 'available' &&
      columns.includes(name) &&
      columns.some((column) => naming.test(column))
      ? [dataset]
      : [];
  });
  /* The table the answer comes from has an ID many times over. */
  const about = findDataset(snapshot, recipe.resultDataset ?? '');
  const list = lists.find((dataset) => dataset !== about) ?? lists[0];
  return list && { key: keyOf(snapshot.id, list.alias), title: plainTitle(snapshot, list).title };
}

type Bound = { bindings: Record<string, ExactBinding>; releaseId?: string };

/** The exact copies a question reads: the publisher's choice, else the current version of each table. */
function bind(snapshot: CatalogSnapshot, recipe: CatalogRecipe): Bound | undefined {
  const { catalog } = snapshot;
  const needed = catalog.relationships.filter((link) => recipe.relationships.includes(link.id));
  if (
    needed.length !== recipe.relationships.length ||
    needed.some(
      (link) =>
        !['same_release', 'version_pair'].includes(link.scope) ||
        link.target.external ||
        link.target.catalog,
    )
  )
    return undefined;
  const together = (pick: (versions: CatalogVersion[]) => CatalogVersion | undefined) => {
    const bindings: Record<string, ExactBinding> = {};
    for (const [name, input] of Object.entries(recipe.inputs)) {
      const dataset = typeof input === 'string' ? findDataset(snapshot, input) : undefined;
      const version = dataset && pick(versionsOf(snapshot, dataset));
      const file =
        version &&
        catalog.representations.find(
          (item) =>
            item.version === version.id &&
            item.availability === 'available' &&
            isRecordResource(snapshot, item),
        );
      if (!dataset || !version || !file) return undefined;
      bindings[name] = {
        datasetId: dataset.id,
        versionId: version.id,
        representationId: file.id,
      };
    }
    return bindings;
  };
  if (needed.some((link) => link.scope === 'same_release')) {
    const selected = new Set(catalog.selections.map((item) => item.release));
    const releases = catalog.releases
      .filter((release) => release.membership === 'complete')
      .sort((a, b) => Number(selected.has(b.id)) - Number(selected.has(a.id)));
    for (const release of releases) {
      const bindings = together((versions) => {
        const inside = versions.filter((version) => release.members.includes(version.id));
        return inside.length === 1 ? inside[0] : undefined;
      });
      if (bindings) return { bindings, releaseId: release.id };
    }
    return undefined;
  }
  const bindings = together((versions) => {
    const dataset = versions[0] && findDataset(snapshot, versions[0].dataset);
    return (dataset && selectedVersion(snapshot, dataset)) ?? versions[0];
  });
  return bindings && { bindings };
}

/** Every question the publisher wrote, or only those that read or produce one dataset. */
export function questionsOf(snapshot: CatalogSnapshot, alias?: string): Question[] {
  const { capabilities } = snapshot;
  const { workflows } = publisherMetadata(snapshot);
  return snapshot.catalog.recipes.flatMap((recipe): Question[] => {
    const about = findDataset(snapshot, recipe.resultDataset ?? '')?.alias;
    const inputs = Object.entries(recipe.inputs).map(([name, input]): Input => {
      const dataset = typeof input === 'string' ? findDataset(snapshot, input) : undefined;
      return dataset
        ? {
            name,
            key: keyOf(snapshot.id, dataset.alias),
            title: plainTitle(snapshot, dataset).title,
          }
        : { name, key: '', title: typeof input === 'string' ? input : input.dataset };
    });
    /* A catalog lists what a question reads in any order. The table its answer comes from is the one it is about. */
    if (about) {
      const main = keyOf(snapshot.id, about);
      inputs.sort((a, b) => Number(b.key === main) - Number(a.key === main));
    }
    if (
      alias &&
      about !== alias &&
      !inputs.some((input) => input.key === keyOf(snapshot.id, alias))
    )
      return [];
    const workflow = workflows.find((item) => item.recipeId === recipe.id);
    const blanks = blanksOf(recipe, workflow?.defaults ?? {});
    const able =
      capabilities.query &&
      (!capabilities.queryRecipeIds || capabilities.queryRecipeIds.includes(recipe.id));
    const bound: Bound | undefined =
      blanks && (able || capabilities.inBrowser)
        ? workflow
          ? { bindings: workflow.bindings }
          : bind(snapshot, recipe)
        : undefined;
    const here =
      !able &&
      bound !== undefined &&
      Object.values(bound.bindings).every((item) => filesOf(snapshot, item.representationId));
    const run = able || here ? bound : undefined;
    return [
      {
        id: recipe.id,
        title:
          workflow?.title ||
          recipe.title?.trim() ||
          columnWords(recipe.id.split(/[:/#]/).at(-1) ?? recipe.id),
        ...(workflow?.summary ? { says: workflow.summary } : {}),
        ...(recipe.resultGrain ? { row: recipe.resultGrain } : {}),
        notes: recipe.notes ?? [],
        blanks: (blanks ?? []).map((blank) => {
          const find = listing(snapshot, recipe, blank);
          return find ? { ...blank, find } : blank;
        }),
        inputs: inputs.map((input) => {
          const version = run?.bindings[input.name]?.versionId;
          const release =
            (run && 'releaseId' in run ? run.releaseId : undefined) ??
            releaseFor(snapshot, version)?.id;
          return version ? { ...input, version, ...(release ? { release } : {}) } : input;
        }),
        path: recipe.sql,
        ...(run
          ? { run, ...(here ? { here: true as const } : {}) }
          : {
              why:
                capabilities.inBrowser && !able
                  ? 'This site can’t open the files this question reads. You can copy it and run it yourself.'
                  : !capabilities.query
                    ? 'This site can’t run it, so copy it and run it on files you download.'
                    : !able
                      ? 'This question can’t run here, because the publisher hasn’t linked it to rows. You can copy it and run it yourself.'
                      : 'This site can’t open the exact versions this question needs. You can copy it and run it yourself.',
            }),
        ...(workflow?.emptyMessage ? { none: workflow.emptyMessage } : {}),
      },
    ];
  });
}

/** What a table can be asked without anyone having written a question for it. */
export type Plain = {
  table: string;
  title: string;
  binding: ExactBinding;
  /** The reader's own browser works it out, because this site's server can't. */
  here?: true;
  counts: Column[];
  amounts: Column[];
  texts: Column[];
  shown: string[];
};
export type PlainId = 'count' | 'most' | 'mention';
export type Choices = Record<string, string>;

const simple = /^(string|boolean|integer|number|date|timestamp|time)$/;
const coded =
  /(^|[_\s])(id|ids|key|code|hash|sha256|url|uri|uuid|number|num|no|zip|fips|lat|lon)$/i;
/** Columns kept for computers. Nobody counts or reads them. */
const forComputers = (name: string) => /(^|[_\s])json$/i.test(name) || traceName.test(name);
const grouping =
  /(^|_)(type|kind|status|state|category|party|agency|chamber|result|outcome|class|group|level|country|region|year|source|language|gender|sector)s?$/i;
const naming = /(^|_)(title|name|subject|headline|description|summary|text|question|label)s?$/i;
/** Amounts that mean something when one row has more than another. */
const summed = /(^|_)(total|amount|usd|dollars|cost|days)(_|$)/i;
const first = (columns: Column[], test: RegExp) =>
  [...columns].sort((a, b) => Number(test.test(b.name)) - Number(test.test(a.name)));

export function plainQuestions(snapshot: CatalogSnapshot, view: DatasetView): Plain | undefined {
  if (!view.read) return undefined;
  const { datasetId, versionId, representationId, releaseId } = view.read;
  const { sql, inBrowser } = snapshot.capabilities;
  if (!sql && !(inBrowser && filesOf(snapshot, representationId))) return undefined;
  const columns = view.columns.filter((column) => simple.test(column.type) && !column.inside);
  const words = columns.filter((column) => column.type === 'string');
  const plain = columns.filter((column) => !coded.test(column.name) && !forComputers(column.name));
  const found = {
    table: /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(view.place.dataset ?? '')
      ? view.place.dataset!
      : 'data',
    title: view.title,
    binding: { datasetId, versionId, representationId, ...(releaseId ? { releaseId } : {}) },
    ...(sql ? {} : { here: true as const }),
    counts: first(
      plain.filter((column) => column.type !== 'number' && column.type !== 'timestamp'),
      grouping,
    ).slice(0, 100),
    amounts: first(
      first(
        plain.filter(
          (column) => /^(integer|number)$/.test(column.type) && !/year/i.test(column.name),
        ),
        summed,
      ),
      /total|amount/i,
    ).slice(0, 100),
    texts: first(words, naming).slice(0, 100),
    shown: [
      ...new Set([
        ...first(words, naming)
          .slice(0, 1)
          .map((column) => column.name),
        /* A code says little beside a name, so it is shown only where there is little else. */
        ...[...plain, ...columns.filter((column) => !plain.includes(column))]
          .slice(0, 6)
          .map((column) => column.name),
      ]),
    ],
  };
  return found.counts.length || found.amounts.length || found.texts.length ? found : undefined;
}

/** The plain questions a table's columns allow, in the order the page offers them. */
export const plainIds = (plain: Plain | undefined): PlainId[] =>
  plain
    ? [
        ...(plain.counts.length ? (['count'] as const) : []),
        ...(plain.amounts.length ? (['most'] as const) : []),
        ...(plain.texts.length ? (['mention'] as const) : []),
      ]
    : [];

/** A name and an amount make a ranking someone would ask for, such as the drug that cost the most. */
const ranks = (plain: Plain): boolean =>
  plain.texts.some((column) => naming.test(column.name)) &&
  plain.amounts.some((column) => summed.test(column.name));

/** The plain question a table opens on. */
export const openingPlain = (plain: Plain | undefined): PlainId | undefined =>
  plain && ranks(plain) ? 'most' : plainIds(plain)[0];

const named = (name: string) => `"${name.replaceAll('"', '""')}"`;
const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** What the count is called, so that it never shares a name with the column it counts. */
export const countName = (column = ''): string =>
  column.toLowerCase() === 'rows' ? 'row_count' : 'rows';

/** The SQL behind a plain question. What a reader types is only ever a quoted value. */
export function plainSql(plain: Plain, id: PlainId, pick: Choices): string {
  const table = named(plain.table);
  const column = named(pick.column ?? '');
  if (id === 'count') {
    const rows = named(countName(pick.column));
    return `SELECT ${column}, count(*) AS ${rows}\nFROM ${table}\nGROUP BY ${column}\nORDER BY ${rows} DESC, ${column}`;
  }
  const shown = [...new Set([...plain.shown.slice(0, 1), pick.column!, ...plain.shown])]
    .map(named)
    .join(', ');
  if (id === 'most')
    return `SELECT ${shown}\nFROM ${table}\nWHERE ${column} IS NOT NULL\nORDER BY ${column} ${pick.way === 'lowest' ? 'ASC' : 'DESC'}`;
  return `SELECT ${shown}\nFROM ${table}\nWHERE ${mentions(column, pick.text ?? '')}`;
}

/** Short SQL that counts and ranks one table, for an address that an assistant opens as it is. */
export function readyMade(plain: Plain): { says: string; sql: string }[] {
  const table = named(plain.table);
  const [group] = plain.counts;
  /* A ranking helps only when it is of something worth ranking, with a name beside it. */
  const name = plain.texts.find((column) => naming.test(column.name));
  const amount = name && plain.amounts.find((column) => summed.test(column.name));
  const top = 'LIMIT 20';
  return [
    ...(group
      ? [
          {
            says: `Rows for each ${group.name}`,
            sql: `SELECT ${named(group.name)}, count(*) AS n FROM ${table} GROUP BY 1 ORDER BY 2 DESC ${top}`,
          },
        ]
      : []),
    ...(name && amount
      ? [
          {
            says: `Rows with the highest ${amount.name}`,
            sql: `SELECT ${named(name.name)}, ${named(amount.name)} FROM ${table} ORDER BY 2 DESC ${top}`,
          },
        ]
      : []),
  ];
}

/** The value a blank stands for, or nothing when what was typed is not that kind of value. */
export function valueOf(blank: Blank, typed: string): ExactValue | undefined {
  try {
    return jsonInput(blank.type === 'string' ? typed : typed.trim(), blank.type);
  } catch {
    return undefined;
  }
}

/**
 * The publisher's SQL with the reader's choices written in, ready to run elsewhere. Quoted text and comments stay as
 * they are. A choice left empty keeps its place, or becomes NULL when the SQL is about to run.
 */
export function filledSql(
  sql: string,
  blanks: Blank[],
  pick: Choices,
  empty: 'kept' | 'null' = 'kept',
): string {
  const said = (blank: Blank | undefined, before: string) => {
    const typed = blank && pick[blank.name];
    if (!blank) return before;
    if (typed === undefined || (typed === '' && !blank.required))
      return empty === 'null' ? 'NULL' : before;
    const value = valueOf(blank, typed);
    return value === undefined
      ? before
      : typeof value === 'string'
        ? quoted(value)
        : typeof value === 'boolean'
          ? String(value)
          : /* A minus after a minus would start a comment. */
            typed.trim().startsWith('-')
            ? `(${typed.trim()})`
            : typed.trim();
  };
  let at = 0;
  return sql.replace(
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\$(\d+)\b|\$([A-Za-z_]\w*)|(?<![:\w]):([A-Za-z_]\w*)|\?/g,
    (part, place?: string, dollar?: string, colon?: string) => {
      if (/^['"/-]/.test(part)) return part;
      if (part === '?') return said(blanks[at++], part);
      if (place) return said(blanks[Number(place) - 1], part);
      return said(
        blanks.find((blank) => blank.name === (dollar ?? colon)),
        part,
      );
    },
  );
}

/** Questions grouped by the table they are mostly about, so a long list can be read. */
export function shelvesOf(questions: Question[]): { title: string; questions: Question[] }[] {
  const shelves = new Map<string, Question[]>();
  for (const question of questions) {
    const title = question.inputs[0]?.title ?? 'Other questions';
    shelves.set(title, [...(shelves.get(title) ?? []), question]);
  }
  return [...shelves].map(([title, list]) => ({ title, questions: list }));
}

export const rowWords = (question: Question) => firstSentence(question.row ?? '');

/** What a count for each value comes to. Values that tie are never told as one winner. */
export function mostWords(
  rows: Row[],
  by: string,
  bars: string,
  more: boolean | undefined,
): string {
  const top = cell(rows[0]!, bars);
  const tied = rows.filter((row) => exactEqual(cell(row, bars), top)).length;
  const each = count(drawnNumber(top) ?? 0, 'row');
  if (rows.length > 1 && tied === rows.length)
    return `${more === false ? '' : 'At least '}${count(tied, 'value')}, each in ${each}`;
  const value = cell(rows[0]!, by);
  const name = blankWords(value) ? 'A blank' : shownText(value).slice(0, 80);
  return tied > 1
    ? `${name} and ${count(tied - 1, 'other')} have the most, with ${each} each`
    : `${name} has the most, with ${each}`;
}

/** Which row has the highest or lowest value. It is named where every row that ties has the same name. */
export function endWords(
  rows: Row[],
  end: { column: string; way: string },
  names?: { name: string },
): string {
  const top = cell(rows[0]!, end.column);
  const value = easyTexts(rows, end.column)(top);
  const tied = rows.filter((row) => exactEqual(cell(row, end.column), top));
  const called = names && names.name !== end.column ? cell(tied[0]!, names.name) : undefined;
  const name = isHash(called) || typeof called !== 'string' ? '' : called.trim();
  return name && tied.every((row) => cell(row, names!.name) === called)
    ? `${name.length > 80 ? `${name.slice(0, 80)}…` : name} has the ${end.way}, ${value}`
    : `The ${end.way} is ${value}`;
}
