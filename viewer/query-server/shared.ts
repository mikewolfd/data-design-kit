/** What the site and the query server say to each other. */
import type { ExactObject } from '../src/domain/types';
import type { OpenTable } from '../src/lib/engine/sql';

export type Question = { tables: OpenTable[]; sql: string; limit: number };
export type Answer = { rows: ExactObject[]; columns: string[]; more: boolean };
/** Why there is no answer. `says` is DuckDB's own message, for whoever wrote the SQL. */
export type Problem = {
  problem: 'sql' | 'time' | 'memory' | 'size' | 'busy' | 'broken';
  says?: string;
};

/** The machine has 4 GiB and half a processor. DuckDB goes over its own limit, so the process is watched too. */
export const limits = {
  engineMemory: '1GB',
  processBytes: 2.5 * 1024 ** 3,
  answerBytes: 480 * 1024,
  questionBytes: 256 * 1024,
  /** Assistants give up on a slow page, so a question gets less time here than in a reader's browser. */
  milliseconds: 25_000,
  /** Questions that may wait for the one being answered. */
  waiting: 4,
};
