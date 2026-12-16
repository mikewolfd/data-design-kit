import {
  exactObjectField,
  exactObjectEntries,
  exactToIntegralBigInt,
  exactSafeInteger,
  exactStringify,
  isExactNumber,
  isObject,
  parseExactData,
} from '../domain/exact';
import { RowActionOutcome, whenClauses } from '../domain/row-actions';
import type { CatalogSnapshot, ExactBinding, ExactObject } from '../domain/types';
import { checkSource, stale } from './index-sources';
import { indexReader, openIndex, type JoinSide, type OpenIndex } from './indexed-view';
import type { ObjectByteStorePort } from './ports';
import { fields, type RecordRoute } from './record-links';
import { fail, isHttpErrorLike, LIMITS, sha256HexWeb } from './shared';

type Side = 'source' | 'target';
const hash = (text: string) => sha256HexWeb(new TextEncoder().encode(text));

function checkEndpoint(side: JoinSide, endpoint: RecordRoute['from'], snapshot: CatalogSnapshot) {
  const dataset = snapshot.catalog.datasets.find(
    (d) => d.alias === endpoint.dataset || d.id === endpoint.dataset,
  );
  if (!side) stale();
  const when = whenClauses(endpoint.when).map((c) => [
    c.field,
    exactStringify(scalar(c.equals, side.columns[c.field]), 0, true),
  ]);
  if (
    side.catalog !== snapshot.id ||
    side.dataset !== dataset?.alias ||
    JSON.stringify(side.fields) !== JSON.stringify(fields(endpoint)) ||
    JSON.stringify(side.when) !== JSON.stringify(when) ||
    JSON.stringify(side.select) !== JSON.stringify(endpoint.select ?? null)
  )
    stale();
  if (side.select) {
    const selected = new Set([...side.fields, ...side.when.map(([k]) => k), ...side.select]);
    if (
      Object.keys(side.columns).length !== selected.size ||
      Object.keys(side.columns).some((k) => !selected.has(k))
    )
      stale();
  }
}

// Use whole UTC seconds and an exact fractional part, including before 1970.
function timestamp(value: unknown) {
  let seconds: number;
  let digits: string;
  if (isObject(value) && value.type === 'timestamp') {
    const unit =
      value.unit === 'ns'
        ? 1n
        : value.unit === 'us'
          ? 1000n
          : value.unit === 'ms'
            ? 1000000n
            : undefined;
    const ticks = exactToIntegralBigInt(value.value);
    if (!unit || ticks === undefined) fail('invalid_key', 'Expected a timestamp with units.');
    const ns = ticks * unit;
    const remainder = ((ns % 1000000000n) + 1000000000n) % 1000000000n;
    seconds = Number((ns - remainder) / 1000000000n);
    digits = String(remainder).padStart(9, '0');
  } else {
    const match =
      typeof value === 'string' &&
      /^(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)?$/.exec(value);
    if (!match) fail('invalid_key', 'Expected an ISO timestamp.');
    seconds = Date.parse(match[1].replace(' ', 'T') + (match[3] || 'Z')) / 1000;
    digits = match[2] ?? '';
  }
  const instant = new Date(seconds * 1000);
  if (!Number.isFinite(instant.getTime())) fail('invalid_key', 'Invalid timestamp.');
  const fraction = digits.replace(/0+$/, '');
  return instant.toISOString().slice(0, 19) + (fraction ? '.' + fraction : '') + 'Z';
}

function scalar(value: unknown, kind: string) {
  if (value === null) return null;
  if (kind === 'timestamp') return timestamp(value);
  if (kind === 'integer' && exactToIntegralBigInt(value) === undefined)
    fail('invalid_key', 'Expected an integer.');
  if (kind === 'date' && isObject(value) && value.type === 'date') {
    const days = exactSafeInteger(value.days);
    if (days !== undefined) return new Date(days * 86400000).toISOString().slice(0, 10);
  }
  if (
    kind === 'binary' &&
    isObject(value) &&
    value.type === 'binary' &&
    value.encoding === 'base64'
  )
    value = value.value;
  if (
    kind === 'number' || kind === 'integer'
      ? isExactNumber(value) || Number.isSafeInteger(value)
      : kind === 'boolean'
        ? typeof value === 'boolean'
        : typeof value === 'string'
  )
    return value;
  fail('invalid_key', 'The record is missing a typed join key.');
}

function keyFor(row: ExactObject, side: JoinSide) {
  return hash(
    exactStringify(
      side.fields.map((k) => scalar(exactObjectField(row, k), side.columns[k])),
      0,
      true,
    ),
  );
}

async function locate(
  store: ObjectByteStorePort,
  opened: OpenIndex,
  key: string,
  target: Side,
  signal: AbortSignal,
) {
  const { ends, group, rows } = opened.index;
  if (!Array.isArray(ends) || group !== 4096 || ends.length !== Math.ceil(rows / group)) stale();
  if (ends.some((last, i) => !/^[a-f0-9]{64}$/.test(last) || (i > 0 && last < ends[i - 1])))
    stale();
  const read = await indexReader(store, opened, signal);
  // Only read the key and counts from the first group that could contain the key.
  const n = ends.findIndex((last) => last >= key);
  if (n < 0) return;
  const start = group * n;
  const slice = await read(start, Math.min(group, rows - start), [
    'key',
    'source_count',
    'target_count',
  ]);
  if (slice.at(-1)?.key !== ends[n]) stale();
  const i = slice.findIndex((r) => r.key === key);
  if (i < 0) return;
  const a = exactSafeInteger(slice[i].source_count),
    b = exactSafeInteger(slice[i].target_count);
  if (!a || !b || a < 0 || b < 0 || start + i + a + b > rows) stale();
  return {
    read,
    begin: start + i + (target === 'target' ? a : 0),
    total: target === 'target' ? b : a,
  };
}

export async function indexedMatches(
  store: ObjectByteStorePort,
  snapshot: CatalogSnapshot,
  route: RecordRoute,
  row: ExactObject,
  fromBinding: ExactBinding,
  toBinding: ExactBinding,
  page: unknown,
  fetchHead?: typeof fetch,
) {
  // The builder only accepts public HTTPS Parquet bindings. Other storage
  // schemes use their own relationship reader without probing the index store.
  function eligible(catalog: CatalogSnapshot, binding: ExactBinding) {
    return (
      catalog.mode === 'application' &&
      catalog.catalog.representations.some(
        (r) =>
          r.id === binding.representationId &&
          r.mediaType === 'application/vnd.apache.parquet' &&
          r.location?.startsWith('https://'),
      )
    );
  }
  if (!eligible(snapshot, fromBinding) || !eligible(route.target, toBinding)) return;
  const signal = AbortSignal.timeout(LIMITS.deadlineMs);
  const view = 'join-' + (await hash(route.relationshipId));
  let opened: OpenIndex;
  try {
    opened = await openIndex(store, view, 'equality-v2', signal);
  } catch (error) {
    // Only absence on a first request permits the ordinary relationship read.
    if (isHttpErrorLike(error) && ['object_missing', 'r2_unconfigured'].includes(error.code)) {
      if (page !== undefined) stale();
      return;
    }
    throw error;
  }
  const { index, version } = opened;
  const { join } = index;
  if (!join || join.id !== route.relationshipId || join.nulls !== route.nulls) stale();
  const forward = route.direction === 'forward';
  const from = forward ? 'source' : 'target',
    to = forward ? 'target' : 'source';
  checkEndpoint(join[from], route.from, snapshot);
  checkEndpoint(join[to], route.to, route.target);
  await Promise.all(
    ([from, to] as const).map(async (s) => {
      const side = join[s];
      const expected = s === from ? fromBinding : toBinding;
      const actual = await checkSource(
        s === from ? snapshot : route.target,
        side.dataset,
        index.sources[s],
        index.digests[s],
        Object.keys(side.columns),
        signal,
        fetchHead,
      );
      if (
        expected.datasetId !== actual.datasetId ||
        expected.versionId !== actual.versionId ||
        expected.representationId !== actual.representationId ||
        (expected.releaseId && expected.releaseId !== actual.releaseId)
      )
        stale();
    }),
  );
  if (
    join[from].when.some(
      ([k, v]) =>
        exactStringify(scalar(exactObjectField(row, k), join[from].columns[k]), 0, true) !== v,
    )
  )
    return new RowActionOutcome({ status: 'missing' });
  const key = await keyFor(row, join[from]);
  const token = await hash([version, route.direction, key].join('/'));
  if (
    page !== undefined &&
    (!isObject(page) ||
      page.token !== token ||
      !Number.isSafeInteger(page.offset) ||
      page.offset < 0)
  )
    fail('cursor_mismatch', 'Reopen this relationship from the first match.', 409);
  const offset = isObject(page) ? page.offset : 0;
  const range = await locate(store, opened, key, to, signal);
  if (!range) return new RowActionOutcome({ status: 'missing' });
  const { read, begin, total } = range;
  if (offset >= total) fail('invalid_cursor', 'The offset is outside this key.');
  const rows = await read(begin + offset, Math.min(10, total - offset));
  const records: ExactObject[] = [];
  const positions = [];
  for (const entry of rows) {
    const member = exactSafeInteger(entry.member),
      pos = exactSafeInteger(entry.row);
    if (
      entry.key !== key ||
      entry.side !== to ||
      typeof entry.record !== 'string' ||
      member === undefined ||
      member < 0 ||
      member >= (index.sources[to].members?.length ?? 1) ||
      pos === undefined ||
      pos < 0
    )
      stale();
    const record = parseExactData(entry.record);
    if (
      !isObject(record) ||
      exactObjectEntries(record).length !== Object.keys(join[to].columns).length ||
      exactObjectEntries(record).some(([k]) => !Object.hasOwn(join[to].columns, k)) ||
      (await keyFor(record as ExactObject, join[to])) !== key ||
      join[to].when.some(([k, v]) => exactStringify(exactObjectField(record, k), 0, true) !== v)
    )
      stale();
    records.push(record as ExactObject);
    positions.push({ member, row: pos });
  }
  return new RowActionOutcome({
    status: total === 1 ? 'singular' : 'multiple',
    records,
    indexPage: { token, offset, total, positions },
  });
}
