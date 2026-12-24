import type { ReadRequest } from '../../domain/types';
import type { Place } from './links';
import type { Label } from './read';

/** What the catalog says about one table, sent to a page that opens single rows from it. */
export type RowSource = {
  place: Place & { dataset: string };
  title: string;
  publisher: string;
  /** What one row is. */
  row?: string;
  known: Label[];
  /** The columns that name one row, when the publisher states them. */
  keys: string[];
  structured: boolean;
  follows: boolean;
  noRows: string;
  read?: ReadRequest;
  /** Linked datasets whose rows can't be opened here. */
  closed: { key: string; title: string }[];
};
