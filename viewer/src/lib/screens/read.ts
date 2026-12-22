/** Opens a page of rows, asking for fewer when the page would be too large. */
import type { ReadRequest, ReadResult } from '../../domain/types';
import { columnWords } from './names';
import { frontOf, type End, type Front, type RowColumn } from './rows';

export type Ask = (request: ReadRequest) => Promise<ReadResult>;
const sizes = [100, 25, 5];
const tooLarge = /^(result_budget|column_budget|browser_budget|file_budget)$/;
const codeOf = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error ? String(error.code) : '';

/** A page of rows, and the page size that worked so the next page can ask for the same. */
export async function readRows(
  ask: Ask,
  request: ReadRequest,
  start = sizes[0]!,
): Promise<{ result: ReadResult; limit: number }> {
  for (const limit of sizes.filter((size) => size <= start)) {
    try {
      const result = await ask({ ...request, limit });
      /* Several rows matched where one was expected, and none was sent. That is not the same as no match. */
      if (result.outcome === 'ambiguous')
        throw new Error(result.reason ?? 'The answer was unclear.');
      if (result.status === 'ok' && Array.isArray(result.rows)) return { result, limit };
      if (tooLarge.test(result.error?.code ?? '') && limit !== sizes.at(-1)) continue;
      throw new Error(result.error?.message ?? result.reason ?? 'The rows were not returned.');
    } catch (error) {
      if (!tooLarge.test(codeOf(error)) || limit === sizes.at(-1)) throw error;
    }
  }
  throw new Error('The rows were not returned.');
}

export type Label = { name: string; label: string; type: string };
/** The columns a page of rows really has, with the catalog's names where it lists them. */
export function columnsIn(result: ReadResult, known: Label[]): RowColumn[] {
  const said = new Map(known.map((column) => [column.name, column]));
  return result.columns.map((name) => {
    const column = said.get(name);
    return { name, label: column?.label ?? columnWords(name), type: column?.type ?? '' };
  });
}

/** Whether a page of rows is the last one. Only a reader that says so can make a table whole. */
export function endOf(result: ReadResult, before = 0): End {
  const seen = before + result.rows.length;
  if (result.nextCursor || result.hasMore === true || result.continuation === 'more') return 'more';
  if (result.total !== undefined && result.total > seen) return 'more';
  if (result.continuation === 'unknown') return 'unknown';
  return result.continuation === 'complete' ||
    result.hasMore === false ||
    result.total !== undefined
    ? 'whole'
    : 'unknown';
}

export async function readFront(ask: Ask, request: ReadRequest, known: Label[]): Promise<Front> {
  const { result } = await readRows(ask, request);
  return frontOf(result.rows, columnsIn(result, known), endOf(result), result.total);
}
