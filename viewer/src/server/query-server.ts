/** Hands an assistant's question to the small query server, which reads the publisher's own files. */
import type { Answer, Problem, Question } from '../../query-server/shared';
import { exactEqual, isObject } from '../domain/exact';
import type { CatalogSnapshot, ExactBinding, ExactValue, QueryResult } from '../domain/types';
import { filledSql, questionsOf, valueOf, writtenValue } from '../lib/screens/ask';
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

/** A little longer than the query server's own limit, plus the time it takes to wake. */
const patienceMs = 40_000;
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

async function ask(server: CloudflareServiceFetcherLike, question: Question): Promise<Answer> {
  let said: Answer | Problem;
  try {
    const response = await server.fetch('https://query-server/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(question),
      signal: AbortSignal.timeout(patienceMs),
    });
    const bytes = await readBoundedBody(response.body, LIMITS.resultBytes);
    said = JSON.parse(new TextDecoder().decode(bytes)) as Answer | Problem;
  } catch {
    said = { problem: 'broken' };
  }
  if ('rows' in said) return said;
  const [code, message, status] = reasons[said.problem] ?? reasons.broken;
  return fail(code, said.says ? `${message} DuckDB says: ${said.says}` : message, status);
}

async function answered(
  server: CloudflareServiceFetcherLike,
  { snapshot, bindings, limit }: Asked,
  { sql, source, recipeId }: { sql: string; source: Uint8Array; recipeId: string },
): Promise<QueryResult> {
  const nothing = { bindings, rows: [], columns: [], returned: 0, transport: TRANSPORT };
  for (const binding of Object.values(bindings)) {
    const { refusal } = checkedReadBinding(snapshot, binding);
    if (refusal) return { ...nothing, status: refusal.status, reason: refusal.reason };
  }
  const tables = openTables(snapshot, bindings);
  const { rows, columns, more } = await ask(server, { tables, sql, limit });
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
): Promise<QueryResult> {
  const request = await asked(service, body);
  const { sql } = request;
  if (typeof sql !== 'string' || !sql.trim() || sql.length > LIMITS.requestBytes)
    fail('invalid_request', 'Supply bounded SQL.');
  if (request.explain || request.columnsByBinding !== undefined)
    fail('invalid_request', 'This server does not take explain or columnsByBinding.');
  const source = new TextEncoder().encode(sql);
  return answered(server, request, { sql, source, recipeId: 'sql' });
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
