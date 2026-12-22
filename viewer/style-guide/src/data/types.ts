/** What a screen needs to know about a dataset. All of it comes from publisher metadata. */
export type Column = { name: string; type: string; says?: string };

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
};

/** The slim record each catalog file carries for search. */
export type Entry = Omit<Dataset, 'columns' | 'about'> & { columns: string[]; joins: number };

export type CatalogFile = { publisher: string; entries: Entry[] };

/** One published join: rows in `from` point at rows in `to`. */
export type Join = { from: string; to: string; fromColumns: string[]; toColumns: string[] };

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
