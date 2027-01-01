/** Hands an assistant's question to the small query server, which reads the publisher's own files. */
import type { Answer, Problem, Question } from '../../query-server/shared';
import { exactEqual, isObject } from '../domain/exact';
import type { CatalogSnapshot, ExactBinding, ExactValue, QueryResult } from '../domain/types';
import { filledSql, questionsOf, valueOf, writtenValue } from '../lib/screens/ask';
import { resolveEdgeCacheOrigin } from './edge-cache';
import { openTables } from './open-tables';
import type { CatalogServicePort, CloudflareServiceFetcherLike } from './ports';
import {
  boundedText,
  checkedReadBinding,
  fail,
  LIMITS,
  pageLimit,
  readBoundedBody,
  resultBudget,
  sha256HexWeb,
  TRANSPORT,
} from './shared';

export const patience = {
  /** A little longer than the query server's own limit, plus the time it takes to wake. */
  answerMs: 40_000,
  /** How long a question goes back to a full line before the asker is told to come back. */
  lineMs: 20_000,
};
const reasons: Record<Problem['problem'], [code: string, message: string, status: number]> = {
  sql: ['invalid_sql', 'The SQL did not run.', 400],
  time: [
    'query_deadline',
    'The question took too long and was stopped. Read fewer rows or columns.',
    504,
  ],
  memory: [
    'query_budget',
    'The question needed too much memory and was stopped. Read fewer rows or columns.',
    413,
  ],
  size: ['result_budget', 'The answer is too large. Ask for fewer rows or shorter values.', 413],
  busy: ['server_busy', 'Other questions are being answered. Try again shortly.', 503],
  broken: ['query_unavailable', 'The query server failed. Try again shortly.', 503],
};

type Bindings = Record<string, ExactBinding>;
type Asked = { snapshot: CatalogSnapshot; bindings: Bindings; limit: number };
type Request = Record<string, unknown>;

async function asked(service: CatalogServicePort, body: unknown): Promise<Asked & Request> {
  if (!isObject(body) || !isObject(body.bindings) || Array.isArray(body.bindings))
    fail('invalid_request', 'Name the catalog and the tables the question reads.');
  const request = body as Request;
  boundedText(request.catalogId, 'catalogId');
  const snapshot = await service.snapshot(request.catalogId);
  if (request.catalogSha256 !== snapshot.identity.catalogSha256)
    fail('catalog_mismatch', 'Catalog SHA-256 mismatch.', 409);
  const bindings = request.bindings as Bindings;
  return { ...request, snapshot, bindings, limit: pageLimit(request.limit) };
}

async function askOnce(
  server: CloudflareServiceFetcherLike,
  question: Question,
  left: number,
  signal?: AbortSignal,
): Promise<Answer | Problem> {
  try {
    const response = await server.fetch('https://query-server/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(question),
      signal: signal
        ? AbortSignal.any([AbortSignal.timeout(left), signal])
        : AbortSignal.timeout(left),
    });
    const bytes = await readBoundedBody(response.body, LIMITS.resultBytes);
    return JSON.parse(new TextDecoder().decode(bytes)) as Answer | Problem;
  } catch {
    return { problem: 'broken' };
  }
}

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', done);
      resolve();
    }, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

/** The server holds a short line and turns the next question away at once, so a turned away question waits here. */
async function ask(
  server: CloudflareServiceFetcherLike,
  question: Question,
  signal?: AbortSignal,
): Promise<Answer> {
  const start = Date.now();
  let said: Answer | Problem = { problem: 'broken' };
  for (let turn = 1; ; turn += 1) {
    if (signal?.aborted) break;
    const asked = Date.now();
    const left = patience.answerMs - (asked - start);
    if (left <= 0) break;
    said = await askOnce(server, question, left, signal);
    if (signal?.aborted) break;
    /* One that already waited in the line and ran out of time has waited enough. */
    const turnedAway = 'problem' in said && said.problem === 'busy' && Date.now() - asked < 5_000;
    const next = Math.min(500 * turn, 2_000) * (0.75 + Math.random() / 2);
    if (!turnedAway || Date.now() - start + next > patience.lineMs) break;
    await pause(next, signal);
    if (signal?.aborted) break;
  }
  if (signal?.aborted) fail('query_unavailable', 'The request was cancelled.', 503);
  if ('rows' in said) return said;
  const [code, message, status] = reasons[said.problem] ?? reasons.broken;
  return fail(code, said.says ? `${message} DuckDB says: ${said.says}` : message, status);
}

const keptSeconds = 3600;
/** A live file changes without a new version, so its answer is kept only for many readers who ask at once. */
const liveSeconds = 60;
/** SQL that can answer differently each time it is asked. */
const changing =
  /\b(random|setseed|uuid|gen_random_uuid|now|today|current_\w+|get_current_\w+|sample|tablesample|version)\b/i;

/**
 * Asks once for many readers. A link to an answer is opened by everyone it is sent to, and the server takes one
 * question at a time. The key names the exact versions read, so a refreshed table is asked again.
 */
async function askOrRecall(
  server: CloudflareServiceFetcherLike,
  question: Question,
  bindings: Bindings,
  seconds: number,
  allowCache: boolean,
  signal?: AbortSignal,
): Promise<Answer> {
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  if (!allowCache || !cache || changing.test(question.sql)) return ask(server, question, signal);
  const said = new TextEncoder().encode(JSON.stringify([question, bindings]));
  const origin = await resolveEdgeCacheOrigin();
  const key = `${origin}/answer/${await sha256HexWeb(said)}`;
  const known = await cache.match(key).catch(() => undefined);
  if (known) {
    const kept = (await known.json().catch(() => undefined)) as Answer | undefined;
    if (kept && Array.isArray(kept.rows)) return kept;
  }
  const answer = await ask(server, question, signal);
  if (signal?.aborted) fail('query_unavailable', 'The request was cancelled.', 503);
  await cache
    .put(
      key,
      new Response(JSON.stringify(answer), {
        headers: {
          'content-type': 'application/json',
          'cache-control': `public, max-age=${seconds}`,
        },
      }),
    )
    .catch(() => undefined);
  return answer;
}

async function answered(
  server: CloudflareServiceFetcherLike,
  { snapshot, bindings, limit }: Asked,
  { sql, source, recipeId }: { sql: string; source: Uint8Array; recipeId: string },
  signal?: AbortSignal,
): Promise<QueryResult> {
  const nothing = { bindings, rows: [], columns: [], returned: 0, transport: TRANSPORT };
  for (const binding of Object.values(bindings)) {
    const { refusal } = checkedReadBinding(snapshot, binding);
    if (refusal) return { ...nothing, status: refusal.status, reason: refusal.reason };
  }
  const tables = openTables(snapshot, bindings);
  const read = Object.values(bindings).map(({ representationId }) => representationId);
  const live = snapshot.catalog.representations.some(
    ({ id, sourceMode }) => sourceMode === 'live_external' && read.includes(id),
  );
  const { rows, columns, more } = await askOrRecall(
    server,
    { tables, sql, limit },
    bindings,
    live ? liveSeconds : keptSeconds,
    snapshot.audience === 'public',
    signal,
  );
  return resultBudget({
    status: 'ok',
    bindings,
    rows,
    columns,
    returned: rows.length,
    hasMore: more,
    continuation: more ? 'more' : 'complete',
    rowOrder: 'query-result',
    transport: TRANSPORT,
    execution: {
      kind: 'owner',
      recipeId,
      sqlSha256: await sha256HexWeb(source),
      inputs: Object.keys(bindings).sort(),
      contextualRelationships: [],
    },
  });
}

/** Runs SQL that an assistant wrote. */
export async function askSql(
  service: CatalogServicePort,
  server: CloudflareServiceFetcherLike,
  body: unknown,
  signal?: AbortSignal,
): Promise<QueryResult> {
  const request = await asked(service, body);
  const { sql } = request;
  if (typeof sql !== 'string' || !sql.trim() || sql.length > LIMITS.requestBytes)
    fail('invalid_request', 'Supply bounded SQL.');
  if (request.explain || request.columnsByBinding !== undefined)
    fail('invalid_request', 'This server does not take explain or columnsByBinding.');
  const source = new TextEncoder().encode(sql);
  return answered(server, request, { sql, source, recipeId: 'sql' }, signal);
}

/** Runs a question its publisher wrote, with the assistant's choices in it. */
export async function askRecipe(
  service: CatalogServicePort,
  server: CloudflareServiceFetcherLike,
  body: unknown,
): Promise<QueryResult> {
  const request = await asked(service, body);
  const { snapshot, bindings } = request;
  const question = questionsOf(snapshot).find((item) => item.id === request.recipeId);
  if (!question) fail('unknown_recipe', 'This recipe is absent from the selected catalog.', 404);
  if (!question.run) fail('not_open', question.why ?? 'This question can’t run here.', 422);
  const wanted = question.run.bindings;
  const same = ({ datasetId, versionId, representationId }: ExactBinding) => ({
    datasetId,
    versionId,
    representationId,
  });
  /* The publisher's question was checked against these versions of its tables, and no others. */
  if (
    Object.keys(bindings).length !== Object.keys(wanted).length ||
    Object.entries(wanted).some(
      ([name, binding]) => !bindings[name] || !exactEqual(same(bindings[name]), same(binding)),
    )
  )
    fail('recipe_inputs', 'Leave out bindings to read the versions this question is for.', 409);
  const parameters = isObject(request.parameters) ? request.parameters : {};
  const names = question.blanks.map(({ name }) => name);
  const unknown = Object.keys(parameters).find((name) => !names.includes(name));
  if (unknown) fail('invalid_request', `The question has no parameter named ${unknown}.`);
  const pick = Object.fromEntries(
    question.blanks.flatMap((blank) => {
      const given = parameters[blank.name] as ExactValue | undefined;
      if (given === undefined || given === null) {
        if (blank.required) fail('invalid_request', `Give the parameter ${blank.name}.`);
        return [];
      }
      const typed = writtenValue(given);
      if (valueOf(blank, typed) === undefined || (blank.options && !blank.options.includes(typed)))
        fail('invalid_request', `The parameter ${blank.name} is not a value this question takes.`);
      return [[blank.name, typed]];
    }),
  );
  const { catalogSha256 } = snapshot.identity;
  const source = await service.companion(snapshot.id, catalogSha256, question.path);
  const sql = filledSql(new TextDecoder().decode(source), question.blanks, pick, 'null');
  return answered(server, request, { sql, source, recipeId: question.id });
}
