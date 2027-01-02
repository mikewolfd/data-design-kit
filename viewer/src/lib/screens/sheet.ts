/** Files a spreadsheet can open: what they are called and how they are saved. */
import type { ExactBinding, ExactValue, ReadRequest } from '../../domain/types';
import { rowsSql, type SheetOrder } from '../engine/sql';
import { count } from './names';
import { cell, sheetLine, sheetMark, type Row, type RowColumn } from './rows';

/** One sheet of Excel holds 1,048,576 rows. */
export const mostSheetRows = 1_000_000;

/** The whole of one table, or the rows of it that match. */
export function tableSource(
  read: ReadRequest,
  filters: { column: string; value: ExactValue; part?: boolean }[] = [],
  order?: SheetOrder,
) {
  const { catalogId, catalogSha256, datasetId, versionId, representationId } = read;
  const rows: ExactBinding = { datasetId, versionId, representationId };
  return {
    body: { catalogId, catalogSha256, bindings: { rows } },
    sql: async () => rowsSql('rows', filters, order),
  };
}
/** What to call every row of a table. The publisher's own count says when they can't fit one sheet. */
export function wholeWords(total: string | undefined): { says: string; first?: true } {
  const known = Number(/^[\d,]+/.exec(total ?? '')?.[0].replaceAll(',', '') || NaN);
  if (known > mostSheetRows)
    return { says: `the first ${count(mostSheetRows, 'row')}`, first: true };
  return { says: known > 1 ? `all ${count(known, 'row')}` : 'every row' };
}

const DANGLING_SLUG_WORD_RE = /(?:-(?:a|an|and|by|for|from|in|of|on|or|the|to|via|with))+$/;

const slug = (text: string, most: number) => {
  const cleaned = text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '');
  const trimmed =
    cleaned.length <= most
      ? cleaned
      : (() => {
          const sliced = cleaned.slice(0, most);
          const lastDash = sliced.lastIndexOf('-');
          return (lastDash >= 16 ? sliced.slice(0, lastDash) : sliced).replace(/-$/g, '');
        })();
  return trimmed.replace(DANGLING_SLUG_WORD_RE, '').replace(/^-|-$/g, '');
};

/** Names a file by its table, its filter and, when rows are missing from it, how many it has. */
export function sheetFile(
  table: string,
  { filter = [], part }: { filter?: string[]; part?: string | undefined } = {},
): string {
  const name = [
    slug(table, 80) || 'rows',
    slug(filter.join(' '), 60),
    part ? slug(part, 60) : '',
  ].filter(Boolean);
  return `${name.join('_')}.csv`;
}
export const firstPart = (rows: number, newest = false) =>
  `${newest ? 'newest' : 'first'} ${count(rows, 'row').replaceAll(',', '')}`;

/** Rows already on the page. `types` is given for an answer worked out here, whose times arrive as standard text. */
export function sheetOf(rows: Row[], columns: RowColumn[], types: Record<string, string> = {}) {
  const timed = (name: string) => /^TIMESTAMP/.test(types[name] ?? '');
  const zoned = (name: string) => types[name] === 'TIMESTAMP WITH TIME ZONE';
  const plain = (name: string, value: unknown) =>
    timed(name) && typeof value === 'string' ? value.replace('T', ' ').replace(/Z$/, '') : value;
  const lines = [
    sheetLine(columns.map(({ name }) => (zoned(name) ? `${name} (UTC)` : name))),
    ...rows.map((row) => sheetLine(columns.map(({ name }) => plain(name, cell(row, name))))),
  ];
  return new Blob([sheetMark, lines.join('\r\n'), '\r\n'], { type: 'text/csv;charset=utf-8' });
}

export function saveFile(name: string, file: Blob) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}
