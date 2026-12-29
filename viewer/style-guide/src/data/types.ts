import type { StateColumn } from './places';

/** What a screen needs to know about a dataset. All of it comes from publisher metadata. */
export type Column = { name: string; type: string; says?: string; codes?: CodeList[] };

export type Dataset = {
  id: string;
  publisher: string;
  title: string;
  /** Build wording the publisher left on the end of the title, shown only with the exact names. */
  titleNote?: string;
  row?: string;
  /** One sentence taken from the description, for when nobody said what a row is. */
  intro?: string;
  about?: string;
  /** The name in the publisher's files, when the title had to be made from it. */
  madeFrom?: string;
  columns: Column[];
  /** Who made the values, in the catalog's own word. */
  origin?: string;
  /** What the publisher keeps the dataset for. */
  role?: string;
  /** The catalog says there are no rows in it. */
  empty?: boolean;
};

/** The slim record each catalog file carries for search. */
export type Entry = Omit<Dataset, 'columns'> & {
  columns: string[];
  joins: number;
  /** Other names the publisher gives the table. */ also?: string[];
  /** Other names it gives columns. */ columnsAlso?: { name: string; column: string }[];
  /** The columns that hold U.S. states. */ states?: StateColumn[];
};

export type CatalogFile = { publisher: string; entries: Entry[] };

/** One published join: rows in `from` point at rows in `to`. */
export type Join = {
  from: string;
  to: string;
  fromColumns: string[];
  toColumns: string[];
  only?: JoinRows[];
};
/** A value a row must have for a join to be about it. */
export type Holds = { field: string; equals: string };
/** The rows a join is about, at each end. Several of them are alternatives. A join without any is about every row. */
export type JoinRows = { from: Holds[]; to: Holds[] };

export type Vote = {
  n: number;
  date: string;
  long: string;
  month: string;
  kind: string;
  result: string;
  yes: number;
  no: number;
  what: string;
  bill?: string;
};

export type Code = { value: string; means?: string };
/** The values a column holds and what each stands for, where the publisher wrote it down. */
export type CodeList = {
  /** The name inside a list or group, when the values belong to a part of the column. */
  part?: string;
  /** The definition allows only these. A list copied from a source can be incomplete. */
  only: boolean;
  codes: Code[];
  caution?: string;
  /** Values that turned up in the data but not in the list, each with the publisher's reason. */
  extra: Code[];
  /** Values in the list that the publisher never found in the data. */
  unseen: string[];
  from?: { url: string; where: string };
  /** The day the publisher compared the list with the data. */
  compared?: string;
};
