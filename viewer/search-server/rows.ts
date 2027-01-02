/** Which rows answer a search, best first. The index is made by `src/ddk/row_search.py`, which splits words the same way. */
import { HODGE_CUT_REQUEST_BYTES } from '../src/lib/graph-analytics';
import {
  COMPACT_GRAPH_RESPONSE_BYTES,
  WORKER_REGEX_MAX_CHARS,
  WORKER_SUGGEST_MAX_LIMIT,
  WORKER_SUGGEST_MAX_QUERY_CHARS,
} from '../src/lib/search-params';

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
  suggestFilters?: Record<string, string[]>;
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
  memberCatalogShas?: Record<string, string>;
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
export type DateKind = 'published' | 'currency' | 'updated';

export const SEARCH_CARD_LIMITS = Object.freeze({
  excerpt: 640,
  stage: 64,
  agency: 160,
  date: 64,
  url: 2048,
});

const DATE_KIND_SET: ReadonlySet<string> = new Set(['published', 'currency', 'updated']);
const CARD_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const CARD_ANY_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CARD_ISO_DATE_RE =
  /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01])(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?)?)?$/;
const CARD_QUARTER_RE = /^\d{4}-Q[1-4]$/i;

export function isDateKind(value: unknown): value is DateKind {
  return typeof value === 'string' && DATE_KIND_SET.has(value);
}

const CARD_EXCERPT_ALNUM_RE = /[\p{L}\p{N}]/gu;
const CARD_EXCERPT_HAS_LETTER_RE = /\p{L}/u;
const CARD_EXCERPT_EDGE_PUNCT_RE = /^[(\[{'"`«»“”‘’.,;:!?\s-]+|[)\]}'"`«»“”‘’.,;:!?\s-]+$/gu;
const CARD_EXCERPT_PLACEHOLDER_RE = /^(?:none|null|n\/a|tbd|unknown|placeholder)$/i;

/** Returns true when sanitized excerpt/snippet text is too short, placeholder-only, or (unless allowed) letterless. */
export function isLowSignalCardExcerpt(
  cleaned: string,
  options?: { allowLetterless?: boolean },
): boolean {
  if ((cleaned.match(CARD_EXCERPT_ALNUM_RE) ?? []).length < 4) return true;
  if (!options?.allowLetterless && !CARD_EXCERPT_HAS_LETTER_RE.test(cleaned)) return true;
  const core = cleaned.replace(CARD_EXCERPT_EDGE_PUNCT_RE, '');
  return CARD_EXCERPT_PLACEHOLDER_RE.test(core);
}

/** Validates a single UTF-16 `[start, end)` highlight span against `textLength`. */
export function isValidSnippetSpan(span: unknown, textLength: number): span is [number, number] {
  return (
    Array.isArray(span) &&
    span.length === 2 &&
    Number.isSafeInteger(span[0]) &&
    Number.isSafeInteger(span[1]) &&
    span[0] >= 0 &&
    span[1] > span[0] &&
    span[1] <= textLength
  );
}

/** Validates an optional single-line card field, failing closed on non-string, control-char, or oversized values. */
export function sanitizeCardText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string' || CARD_CONTROL_CHAR_RE.test(value)) return undefined;
  const cleaned = value
    .replace(/[\t\n\r]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (!cleaned || Array.from(cleaned).length > maxChars) return undefined;
  return cleaned;
}

/** Validates an optional card excerpt, rejecting control chars, short punctuation fragments, letterless codes, and placeholders. */
export function sanitizeCardExcerpt(value: unknown): string | undefined {
  const cleaned = sanitizeCardText(value, SEARCH_CARD_LIMITS.excerpt);
  if (cleaned === undefined || isLowSignalCardExcerpt(cleaned)) return undefined;
  return cleaned;
}

/** Validates an optional ISO-8601, year, or quarter date/currency string without coercing updatedAt/asOfDate into publication_date. */
export function sanitizeCardDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || CARD_ANY_CONTROL_CHAR_RE.test(value)) return undefined;
  const trimmed = value.trim();
  if (!trimmed || Array.from(trimmed).length > SEARCH_CARD_LIMITS.date) return undefined;
  if (CARD_ISO_DATE_RE.test(trimmed)) {
    if (trimmed.length >= 10) {
      const day = trimmed.slice(0, 10);
      const ms = Date.parse(`${day}T00:00:00Z`);
      if (!Number.isFinite(ms) || !new Date(ms).toISOString().startsWith(day)) return undefined;
    }
    return trimmed;
  }
  if (CARD_QUARTER_RE.test(trimmed)) return trimmed;
  return undefined;
}

/** Validates an optional external link, allowing only http: and https: URLs. */
export function safeCardUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || CARD_ANY_CONTROL_CHAR_RE.test(value)) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > SEARCH_CARD_LIMITS.url) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export type SanitizedCardFields = {
  excerpt?: string;
  stage?: string;
  agency?: string;
  updatedAt?: string;
  asOfDate?: string;
  dateKind?: DateKind;
};

/** Extracts only valid, bounded optional H6 card fields; invalid values are omitted (fail closed). */
export function extractH6CardFields(row: Record<string, unknown>): SanitizedCardFields {
  const out: SanitizedCardFields = {};
  const excerpt = sanitizeCardExcerpt(row.excerpt);
  if (excerpt !== undefined) out.excerpt = excerpt;
  const stage = sanitizeCardText(row.stage, SEARCH_CARD_LIMITS.stage);
  if (stage !== undefined) out.stage = stage;
  const agency = sanitizeCardText(row.agency, SEARCH_CARD_LIMITS.agency);
  if (agency !== undefined) out.agency = agency;
  const updatedAt = sanitizeCardDate(row.updatedAt);
  if (updatedAt !== undefined) out.updatedAt = updatedAt;
  const asOfDate = sanitizeCardDate(row.asOfDate);
  if (asOfDate !== undefined) out.asOfDate = asOfDate;
  if (isDateKind(row.dateKind)) out.dateKind = row.dateKind;
  return out;
}

const H6_CHECKED_KEYS = [
  'excerpt',
  'snippet',
  'stage',
  'agency',
  'updatedAt',
  'asOfDate',
  'dateKind',
  'date',
  'publication_date',
  'link',
  'source_url',
] as const;

function isValidWireSnippet(raw: unknown): boolean {
  if (raw === null) return true;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (obj.redacted === true) return true;
  if (typeof obj.text !== 'string' || !Array.isArray(obj.spans)) return false;
  const maxChars = limits.snippet + 4; // `around()` may wrap text with `'… '` and `' …'`.
  const text = sanitizeCardText(obj.text, maxChars);
  if (text === undefined || text !== obj.text) return false;
  if (!obj.spans.every((span) => isValidSnippetSpan(span, text.length))) return false;
  return !isLowSignalCardExcerpt(text, { allowLetterless: obj.spans.length > 0 });
}

/** Sanitizes optional H6 card/date/link/snippet fields on a wire row while preserving valid H5/H6 rows intact. */
export function sanitizeWireRowCardFields<T extends Record<string, unknown>>(row: T): T {
  let changed = false;
  let next: Record<string, unknown> | undefined;
  const set = (key: string, value: unknown) => {
    changed = true;
    next ??= { ...row };
    if (value === undefined) delete next[key];
    else next[key] = value;
  };
  for (const key of H6_CHECKED_KEYS) {
    if (!(key in row) || row[key] === undefined) continue;
    const raw = row[key];
    if (key === 'excerpt') {
      const val = sanitizeCardExcerpt(raw);
      if (val !== raw) set(key, val);
    } else if (key === 'snippet') {
      if (typeof raw === 'string') {
        const val = sanitizeCardExcerpt(raw);
        if (val !== raw) set(key, val);
      } else if (!isValidWireSnippet(raw)) {
        set(key, undefined);
      }
    } else if (key === 'stage') {
      const val = sanitizeCardText(raw, SEARCH_CARD_LIMITS.stage);
      if (val !== raw) set(key, val);
    } else if (key === 'agency') {
      const val = sanitizeCardText(raw, SEARCH_CARD_LIMITS.agency);
      if (val !== raw) set(key, val);
    } else if (
      key === 'date' ||
      key === 'publication_date' ||
      key === 'updatedAt' ||
      key === 'asOfDate'
    ) {
      const val = sanitizeCardDate(raw);
      if (val !== raw) set(key, val);
    } else if (key === 'dateKind') {
      if (!isDateKind(raw)) set(key, undefined);
    } else if (key === 'link' || key === 'source_url') {
      const val = safeCardUrl(raw);
      if (val !== raw) set(key, val);
    }
  }
  return (changed ? next : row) as T;
}

/** Sanitizes optional H6 card/date/link fields across `answer.rows` without copying clean payloads. */
export function sanitizeSearchAnswerCards<T>(answer: T): T {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return answer;
  const rec = answer as Record<string, unknown>;
  if (!Array.isArray(rec.rows) || rec.rows.length === 0) return answer;
  let changed = false;
  const rows = rec.rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const sanitized = sanitizeWireRowCardFields(row as Record<string, unknown>);
    if (sanitized !== row) changed = true;
    return sanitized;
  });
  return (changed ? { ...rec, rows } : answer) as T;
}

export type FoundRow = import('../src/lib/search-rank').RowRanking & {
  recencyPolicy?: 'none';
  dataset: string;
  key: (string | number)[];
  title: string;
  date?: string;
  publication_date?: string;
  updatedAt?: string;
  asOfDate?: string;
  dateKind?: DateKind;
  link?: string;
  source_url?: string;
  excerpt?: string;
  stage?: string;
  agency?: string;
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

export const MAX_ALLOWED_SUBREQUESTS = 2000;

export const limits = {
  query: 300,
  pageRows: 50,
  /** Candidates read from each table for one search. */
  candidates: 50,
  snippet: 240,
  questionBytes: 32_768,
  /** Route-scoped JSON body cap for caller-supplied `hodge-cut` edge graphs. */
  hodgeCutBytes: HODGE_CUT_REQUEST_BYTES,
  suggestQuery: WORKER_SUGGEST_MAX_QUERY_CHARS,
  suggestLimit: WORKER_SUGGEST_MAX_LIMIT,
  regexMaxChars: WORKER_REGEX_MAX_CHARS,
  compactGraphBytes: COMPACT_GRAPH_RESPONSE_BYTES,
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
