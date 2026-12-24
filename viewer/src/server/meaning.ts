/** Finds tables by what they mean, for searches whose words no table uses. Off unless the site is given a model. */
import { canBeClosest } from '../lib/screens/closest';
import type { Entry } from '../lib/screens/compact';
import type { CloudflareAiLike, CloudflareWorkerEnv, MeaningPort } from './ports';
import { fail, LIMITS, sha256HexWeb } from './shared';

const model = '@cf/baai/bge-small-en-v1.5';
/** The model was trained with this in front of a search, and nothing in front of what is searched. */
const asSearch = 'Represent this sentence for searching relevant passages: ';
/** Unrelated words score up to about 0.6 against some table, so less than that says nothing. */
const closeEnough = 0.6;
const offered = 20;
/** The model reads about this much and leaves out the rest. */
const readLength = 2_000;
/** The most texts Cloudflare takes at once. */
const batch = 100;

const unavailable = () =>
  fail('meaning_unavailable', 'Tables could not be compared by meaning. Try again shortly.', 503);

/** Answers come from outside, so their shape is checked before anything is worked out from them. */
function checkedVectors(value: unknown, expected: number): number[][] {
  const vectors = value as number[][];
  const size = Array.isArray(vectors) && Array.isArray(vectors[0]) ? vectors[0].length : 0;
  if (
    !size ||
    vectors.length !== expected ||
    !vectors.every((one) => one.length === size && one.every(Number.isFinite))
  )
    unavailable();
  return vectors;
}

/** Cloudflare's own model. The vectors of tables wait in Cloudflare's cache, so a new copy of the site does not pay for them again. */
export class CloudflareMeaning implements MeaningPort {
  constructor(
    private readonly ai: CloudflareAiLike,
    private readonly cache: () => Promise<Cache | undefined> = async () =>
      typeof caches === 'undefined' ? undefined : caches.open('ddk-meaning'),
  ) {}

  async vectors(texts: string[], keep: boolean): Promise<number[][]> {
    const cache = keep ? await this.cache() : undefined;
    const digest =
      cache && (await sha256HexWeb(new TextEncoder().encode(JSON.stringify([model, texts]))));
    const address = `https://meaning.invalid/${digest}`;
    const kept = await cache?.match(address);
    if (kept) return checkedVectors(await kept.json(), texts.length);
    /* "cls" is how the model was trained. Vectors made the other way can't be compared with these. */
    const { data } = await this.ai.run(model, { text: texts, pooling: 'cls' });
    const vectors = checkedVectors(data, texts.length);
    await cache?.put(
      address,
      new Response(JSON.stringify(vectors), {
        headers: { 'content-type': 'application/json', 'cache-control': 'max-age=2592000' },
      }),
    );
    return vectors;
  }
}

/** A server that answers like OpenAI's /v1/embeddings, such as one on the same computer. */
export class HttpMeaning implements MeaningPort {
  constructor(
    private readonly address: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async vectors(texts: string[]): Promise<number[][]> {
    const response = await this.fetchImpl(this.address, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: texts }),
      signal: AbortSignal.timeout(LIMITS.meaningMs),
    });
    if (!response.ok) unavailable();
    const { data } = (await response.json()) as { data?: { embedding: number[] }[] };
    return checkedVectors(
      data?.map(({ embedding }) => embedding),
      texts.length,
    );
  }
}

export function createMeaningFromEnv(
  env: CloudflareWorkerEnv,
  fetchImpl?: typeof fetch,
): MeaningPort | undefined {
  if (env.AI) return new CloudflareMeaning(env.AI);
  return env.DDK_MEANING_URL ? new HttpMeaning(env.DDK_MEANING_URL, fetchImpl) : undefined;
}

const unit = (vector: number[]) => {
  const length = Math.hypot(...vector) || 1;
  return Float32Array.from(vector, (value) => value / length);
};
const alike = (one: Float32Array, other: Float32Array) =>
  one.reduce((sum, value, at) => sum + value * other[at]!, 0);

const textOf = ({ title, row, about }: Entry) =>
  `${title}. ${row ?? ''} ${about ?? ''}`.trim().slice(0, readLength);

/** What each text came out as, so a table is only sent again when its words change. */
const known = new WeakMap<MeaningPort, Map<string, Float32Array>>();

async function vectorsOf(meaning: MeaningPort, texts: string[]): Promise<Float32Array[]> {
  const before = known.get(meaning);
  const missing = [...new Set(texts)].filter((text) => !before?.has(text));
  const groups = Array.from({ length: Math.ceil(missing.length / batch) }, (_, at) =>
    missing.slice(at * batch, (at + 1) * batch),
  );
  const made = (await Promise.all(groups.map((group) => meaning.vectors(group, true)))).flat();
  const fresh = new Map(missing.map((text, at) => [text, unit(made[at]!)]));
  const all = new Map(texts.map((text) => [text, (fresh.get(text) ?? before?.get(text))!]));
  known.set(meaning, all);
  return texts.map((text) => all.get(text)!);
}

/** The IDs of the tables closest in meaning to a search, best first. None when nothing is close. */
export async function closeInMeaning(
  meaning: MeaningPort,
  entries: Entry[],
  query: string,
): Promise<string[]> {
  const tables = entries.filter(canBeClosest);
  if (tables.length > LIMITS.meaningTables)
    fail('meaning_budget', 'This site has too many tables to compare by meaning.', 413);
  if (!tables.length) return [];
  const [vectors, [asked]] = await Promise.all([
    vectorsOf(meaning, tables.map(textOf)),
    meaning.vectors([asSearch + query], false),
  ]);
  const wanted = unit(asked!);
  return tables
    .map(({ id }, at) => ({ id, score: alike(wanted, vectors[at]!) }))
    .filter(({ score }) => score >= closeEnough)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, offered)
    .map(({ id }) => id);
}
