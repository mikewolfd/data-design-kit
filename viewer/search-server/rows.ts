/** Which rows answer a search, best first. The index is made by `src/ddk/row_search.py`, which splits words the same way. */

export type RowVectorSpace = {
  vectorSpaceId: string;
  encoderModel?: string;
  dim: number;
  metric: string;
  mrlTrained?: boolean;
};

/** One searched table, as `current.json` describes it. `index` is the folder of its own index. */
export type RowTable = {
  dataset: string;
  datasetId: string;
  versionId: string;
  key: string[];
  title: string;
  text: string[];
  identifiers?: string[];
  recencyPolicy?: 'none' | 'hyperbolic';
  date?: string;
  link?: string;
  facets?: string[];
  metadataFields?: string[];
  group_by?: string;
  vectorSpace?: RowVectorSpace;
  passages?: Record<string, unknown> | string;
  shardDirectory?: unknown;
  index: string;
  source?: string;
  rows: number;
  /** Rows whose text was too long and was cut. */
  long: number;
  /** The file can change without a new version. */
  live?: boolean;
};
export type RowIndex = {
  schema_version: 'ddk-row-search-v1';
  catalog: string;
  tables: RowTable[];
};
export type ExactKeyShard = {
  shardId: number;
  index: string;
  rows: number;
  pinnedMetaBytes?: number;
};
export type ExactKeyLookupIndexMeta = {
  name: string;
  fields: string[];
  keyEncoding: 'raw' | 'at' | 'hex' | 'colon';
  cardinality: 'one-to-one' | 'one-to-many' | 'partial' | 'many-to-many';
};
export type ExactKeyTableMeta = {
  dataset: string;
  datasetId: string;
  versionId: string;
  key: string[];
  hashShardCount?: number;
  shardHashAlgorithm?: string;
  shards?: ExactKeyShard[];
  lookupIndexes: ExactKeyLookupIndexMeta[];
  statusField?: string;
  successorField?: string;
  payloadFields?: string[];
  index: string;
  source?: string;
  rows: number;
  pinnedMetaBytes?: number;
  live?: boolean;
};
export type BlockShardsMeta = {
  format: 'graph_block_shards_v1';
  url: string;
  nbytes: number;
  sha256: string;
};
export type GraphManifestMeta = {
  index: string;
  source?: string;
  fsgxHeaderBytes?: number;
  hasExtMeta?: boolean;
  blockShards?: BlockShardsMeta;
  blockShardsMetaCapAudit?: Record<string, unknown>[];
  nodes: number;
  edges: number;
  pinnedDirBytes?: number;
  pinnedNodeKeyMetaBytes?: number;
  includeExternalStubs?: boolean;
  nodeTables: Record<string, unknown>[];
  edgeTypes: Record<string, unknown>[];
  linksLeftOut?: { id: string; link: Record<string, unknown> }[];
};
export type SearchGraphManifestV2 = {
  schema_version: 'ddk-search-graph-v2';
  catalog: string;
  catalogSha256?: string;
  releaseDigest?: string;
  engineId?: string;
  capabilities: string[];
  passages?: Record<string, unknown> | string;
  planes: {
    search?: RowTable[];
    superIndex?: Record<string, unknown>;
    exactKeys?: ExactKeyTableMeta[];
    graph?: GraphManifestMeta;
  };
};
export type AnyRowManifest = RowIndex | SearchGraphManifestV2;
export type RowQuestion = {
  query: string;
  matching: 'all' | 'any';
  dataset?: string;
  limit: number;
  page: number;
};
export type FoundRow = import('../src/lib/search-rank').RowRanking & {
  recencyPolicy?: 'none';
  dataset: string;
  key: (string | number)[];
  title: string;
  date?: string;
  link?: string;
  score?: number;
  snippet?: { text: string; spans: [number, number][] } | null;
  facets?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};
export type AnswerTable = RowTable | ExactKeyTableMeta;
export type RowAnswer = {
  schema_version?: string;
  catalog: string;
  tables: AnswerTable[];
  rows: FoundRow[];
  more: boolean;
  /** The best candidates were read and others were not, so a row that matches may be missing. */
  unread: boolean;
  /** Tables not searched, or searched only in part, because the search had read as much as it may. */
  unreadTables?: string[];
  nextCursor?: string | null;
  degraded?: boolean;
  subrequests?: number;
};
export type RowProblemKind = 'question' | 'missing' | 'unsupported' | 'broken' | 'interrupted';
export type RowProblem = { problem: RowProblemKind };

export const MAX_ALLOWED_SUBREQUESTS = 250;

export const limits = {
  query: 300,
  pageRows: 50,
  /** Candidates read from each table for one search. */
  candidates: 50,
  snippet: 240,
  questionBytes: 32_768,
  answerBytes: 512 * 1024,
  manifestTtlMs: 30_000,
  /** Subrequest budget for single-table operations (Workers Paid default). */
  maxSubrequests: 120,
  /** Explicit multi-table fanout subrequest budget (Workers Paid). */
  maxFanoutSubrequests: 250,
  maxHops: 6,
  maxNeighbors: 100,
  maxResolveMatches: 50,
};

const isWord = /[\p{L}\p{N}]+/gu;
const plain = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
export const wordsOf = (text: string): string[] => plain(text).match(isWord) ?? [];

/** The words to look up. A code such as 106-hr-3244 is also looked up in one piece, which finds it among similar ones. */
export function lookup(query: string): string {
  const codes = query.split(/\s+/).flatMap((token) => {
    const parts = wordsOf(token);
    return parts.length > 1 && /\d/.test(token) && token.length <= 64 ? [parts.join('')] : [];
  });
  return [...wordsOf(query), ...codes].join(' ');
}

/** The part of a text around the first word that matches, with every match in it marked. */
export function around(text: string, wanted: ReadonlySet<string>): FoundRow['snippet'] {
  const matches = [...text.matchAll(isWord)].filter(([word]) => wanted.has(plain(word)));
  if (!text) return undefined;
  const start = Math.max(0, (matches[0]?.index ?? 0) - limits.snippet / 4);
  const from = start && text.indexOf(' ', start) + 1;
  const to = Math.min(text.length, from + limits.snippet);
  const [before, after] = [from ? '… ' : '', to < text.length ? ' …' : ''];
  const spans = matches.flatMap(({ index, 0: word }): [number, number][] =>
    index >= from && index + word.length <= to
      ? [[index - from + before.length, index - from + before.length + word.length]]
      : [],
  );
  return { text: before + text.slice(from, to) + after, spans };
}

/** What one table's index answered, best first. */
export type Candidates = { table: RowTable; texts: string[] };
type Document = [
  key: (string | number)[],
  title: string,
  body: string,
  date: string,
  link: string,
  spellings: string,
  identifiers?: string[],
];

/** Best first from each list in turn, because scores from separate indexes can't be compared. */
export const inTurn = <T>(lists: T[][]): T[] =>
  Array.from({ length: Math.max(0, ...lists.map((list) => list.length)) }, (_, place) =>
    lists.flatMap((list) => list.slice(place, place + 1)),
  ).flat();

/**
 * Orders the candidates: a title or key that is exactly the search, then rows with every word, then the rest when
 * `matching` is "any". Within each group the tables take turns.
 */
export function pick(catalog: string, question: RowQuestion, found: Candidates[]): RowAnswer {
  const words = wordsOf(question.query);
  const wanted = new Set(words);
  const whole = words.join(' ');
  const ranked = found.map(({ table, texts }) =>
    texts.map((text) => {
      const [key, title, body, date, link, spellings, identifiers = []] = JSON.parse(
        text,
      ) as Document;
      const has = new Set(wordsOf([...key, title, body, spellings, ...identifiers].join(' ')));
      const exact = [title, ...key.map(String)].some((value) => wordsOf(value).join(' ') === whole);
      const rank = exact ? 0 : words.every((word) => has.has(word)) ? 1 : 2;
      const snippet = around(body, wanted);
      const row: FoundRow = {
        dataset: table.dataset,
        key,
        title,
        ...(date ? { date } : {}),
        ...(link ? { link } : {}),
        ...(snippet ? { snippet } : {}),
      };
      return { rank, row };
    }),
  );
  const ordered = (question.matching === 'any' ? [0, 1, 2] : [0, 1]).flatMap((rank) =>
    inTurn(ranked.map((list) => list.filter((one) => one.rank === rank))),
  );
  const end = question.page * question.limit;
  return {
    catalog,
    tables: found.map(({ table }) => table),
    rows: ordered.slice(end - question.limit, end).map(({ row }) => row),
    more: ordered.length > end,
    unread: found.some(({ texts }) => texts.length >= limits.candidates),
  };
}
