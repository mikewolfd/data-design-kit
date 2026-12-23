import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/* Build time only. All 237 rows of the budget office's receipts, as the hard-case examples hold them. */
const held = JSON.parse(
  readFileSync(join(process.cwd(), '../examples/hard-cases/rows/budget.json'), 'utf8'),
) as { columns: string[]; rows: unknown[][] };

/** The rows as text, in the order of the columns given. */
export const receipts = (columns: string[]): string[][] =>
  held.rows.map((row) =>
    columns.map((name) => {
      const value = row[held.columns.indexOf(name)];
      return value === null || value === undefined ? '' : String(value);
    }),
  );
