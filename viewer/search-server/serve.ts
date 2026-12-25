/** Answers searches of catalogs' rows from index files in R2. A search engine reads the files, and `rows.ts` picks the rows. */
import { limits, lookup, pick, type RowIndex, type RowProblem, type RowQuestion } from './rows';

export type Bucket = { get(key: string): Promise<{ json(): Promise<unknown> } | null> };
type Env = { ROW_SEARCH_BUCKET: Bucket };
/** Finds the rows of one index that have any of the words, best first. `folder` is where its files are in the bucket. */
export type Engine = (
  bucket: Bucket,
  folder: string,
  words: string,
  limit: number,
  context: unknown,
) => Promise<string[]>;

/** How long a copy of `current.json` is used before a new index is looked for. */
const freshFor = 60_000;

const say = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
const problem = (name: RowProblem['problem'], status: number) => say({ problem: name }, status);

function questionOf(value: unknown): RowQuestion | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { query, matching, dataset, limit, page } = value as RowQuestion;
  const good =
    typeof query === 'string' &&
    query.length <= limits.query &&
    lookup(query) !== '' &&
    (matching === 'all' || matching === 'any') &&
    (dataset === undefined || typeof dataset === 'string') &&
    Number.isInteger(limit) &&
    limit >= 1 &&
    limit <= limits.pageRows &&
    Number.isInteger(page) &&
    page >= 1;
  return good ? { query, matching, limit, page, ...(dataset ? { dataset } : {}) } : undefined;
}

export function rowSearchWorker(search: Engine) {
  const known = new Map<string, { index: RowIndex; read: number }>();

  async function indexOf(bucket: Bucket, name: string): Promise<RowIndex | undefined> {
    const kept = known.get(name);
    if (kept && Date.now() - kept.read < freshFor) return kept.index;
    const stored = await bucket.get(`${name}/current.json`);
    if (!stored) return undefined;
    const index = (await stored.json()) as RowIndex;
    if (index.schema_version !== 'ddk-row-search-v1') throw new Error('Unknown index version.');
    known.set(name, { index, read: Date.now() });
    return index;
  }

  async function candidates(bucket: Bucket, folder: string, query: string, context: unknown) {
    const texts = await search(bucket, folder, lookup(query), limits.candidates, context);
    /* A row whose text did not arrive can't be judged, and leaving it out would hide a match. */
    if (!texts.every((text) => typeof text === 'string'))
      throw new Error('A row arrived without its text.');
    return texts;
  }

  return {
    async fetch(request: Request, env: Env, context: unknown): Promise<Response> {
      const name = /^\/([a-z0-9][a-z0-9-]{0,63})$/.exec(new URL(request.url).pathname)?.[1];
      if (!name) return problem('missing', 404);
      if (request.method !== 'POST') return problem('question', 405);
      const body = await request.text();
      if (body.length > limits.questionBytes) return problem('question', 413);
      let question: RowQuestion | undefined;
      try {
        question = questionOf(JSON.parse(body));
      } catch {
        /* Not JSON, so there is no question. */
      }
      if (!question) return problem('question', 400);
      try {
        const index = await indexOf(env.ROW_SEARCH_BUCKET, name);
        if (!index) return problem('missing', 404);
        const { dataset, query } = question;
        const tables = index.tables.filter((table) => !dataset || table.dataset === dataset);
        if (!tables.length) return problem('missing', 404);
        const found = await Promise.all(
          tables.map(async (table) => ({
            table,
            texts: await candidates(
              env.ROW_SEARCH_BUCKET,
              `${name}/${table.index}`,
              query,
              context,
            ),
          })),
        );
        return say(pick(index.catalog, question, found));
      } catch (error) {
        console.error('row search failed', error instanceof Error ? error.message : error);
        return problem('broken', 503);
      }
    },
  };
}
