import type { ReadRequest } from '../../domain/types';
import type { Place } from './links';
import type { Label } from './read';

/** Disclosed catalog graph metadata exposed only when the catalog has a configured graph index. */
export type RowGraphMetadata = {
  /** The catalog copy that supplied the disclosed keys and relationships. */
  catalogSha256?: string;
  /** Maximum steps allowed by `/api/graph` for targeted path finding (up to 6). */
  maxHops: number;
  /** Disclosed datasets keyed by alias, with plain titles and ordered primary-key columns. */
  datasets: Record<string, { title: string; keys: string[] }>;
  /** Short plain-English relationship descriptions keyed by relationship id. */
  edges: Record<string, string>;
};

/** Disclosed exact secondary-key lookup indexes exposed only when `/api/resolve` is configured. */
export type RowExactKeyMetadata = {
  datasets: Record<
    string,
    {
      title: string;
      lookupIndexes: Array<{ name: string; fields: string[] }>;
    }
  >;
};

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
  /** Present when this catalog has a graph index supporting multi-step row paths. */
  graph?: RowGraphMetadata;
  /** Present when this catalog has disclosed exact secondary-key lookup indexes. */
  exactKey?: RowExactKeyMetadata;
};
