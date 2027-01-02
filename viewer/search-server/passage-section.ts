/**
 * Generic DDK passage/section reader (`/<catalog>/passages/section`).
 *
 * Dependency tier: pure Web Standards / Cloudflare Workers runtime (zero Node-only deps).
 * Reads `FSTX0001` (`deflate-raw`, `docsPerFrame >= 1`), `FSPG0001` page offsets, and optional
 * `citations.fstx` + `citations_doc_map.u32` via bounded R2 Range GETs.
 */

export const SECTION_CHARS = 16_000;
export const MAX_SECTION_URL_CHARS = 32_768;
export const MAX_QUOTE_CHARS = 2_000;
export const MAX_SECTION_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_DOC_ID_MAP_BYTES = 16 * 1024 * 1024;
export const MAX_PLANE_HEADER_BYTES = 16 * 1024 * 1024;
export const MAX_COMPRESSED_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_DECOMPRESSED_FRAME_BYTES = 16 * 1024 * 1024;
export const MAX_PAGE_OFFSETS_PER_DOC = 131_072;
const HEADER_PROBE_BYTES = 4_096;
const MAX_DOC_MAP_PROBES = 16;
const MAX_DOC_MAP_WHOLE_BYTES = 64 * 1024;
const MAX_DOC_MAP_WINDOW_ENTRIES = 1_024;
const MAX_SOURCE_SEGMENTS = 64;
const MAX_QUERY_FIELDS = 12;
const CACHE_IMMUTABLE = 'public, max-age=3600, immutable';
const CACHE_NO_STORE = 'no-store';

const SHA256_HEX_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const COLLECTION_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ASCII_DIGITS_RE = /^[0-9]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ENCODED_PATH_BAD_RE = /%(?:2e|2f|5c|00)/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SECTION_PATHS = new Set(['/page', '/passage', '/v1/record']);

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER_FATAL = new TextDecoder('utf-8', { fatal: true });

export type PassageSectionBucketObject = {
  json?(): Promise<unknown>;
  arrayBuffer?(): Promise<ArrayBuffer>;
  size?: number;
  body?: ReadableStream<Uint8Array>;
};

export type PassageSectionBucket = {
  get(
    key: string,
    options?: {
      range?: { offset: number; length: number };
    },
  ): Promise<PassageSectionBucketObject | null>;
};

export type PassageSectionProblem = 'question' | 'missing' | 'unsupported' | 'broken' | 'interrupted';

export class PassageSectionError extends Error {
  readonly status: number;
  readonly code: string;
  readonly problem: PassageSectionProblem;

  constructor(status: number, code: string, problem: PassageSectionProblem, message: string) {
    super(message);
    this.name = 'PassageSectionError';
    this.status = status;
    this.code = code;
    this.problem = problem;
  }

  toEnvelope() {
    return {
      problem: this.problem,
      code: this.code,
      status: this.status,
      message: this.message,
    };
  }
}

export type SourceSegment = { start: number; end: number };

export type ParsedPassageSectionUrl = {
  rawUrl: string;
  path: '/page' | '/passage' | '/v1/record';
  id: string;
  configVersion: string;
  collection?: string;
  field?: string;
  page?: number;
  at?: number;
  match?: string;
  start?: number;
  end?: number;
  edition?: string;
  sha256?: string;
  pinned: boolean;
  markSegments?: SourceSegment[];
};

export type ResolvedCitationsConfig = {
  metaKey: string;
  framesKey: string | null;
  docMapKey: string;
  docMapEntries?: number;
};

export type ResolvedSectionConfig = {
  textMetaKey: string;
  textFramesKey: string | null;
  pageOffsetsKey: string | null;
  exactKeysMetaKey: string | null;
  exactKeysPrefix: string | null;
  exactKeysDataset: string | null;
  exactKeysIndexName: string | null;
  docIdField: string | null;
  docIdMapKey: string | null;
  idFormat: 'external' | 'doc_id';
  defaultField: string | null;
  citations: ResolvedCitationsConfig | null;
  releaseId: string | null;
  configVersion: string | null;
  maxSectionChars: number;
};

export type ExactKeyLookupContext = {
  exactKeysDataset: string;
  exactKeysIndexName: string | null;
  docIdField: string | null;
};

export type PassageSectionResult = {
  payload: Record<string, unknown>;
  cacheControl: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function forbidden(message = 'Access to this passage resource was refused by disclosure policy.'): never {
  throw new PassageSectionError(403, 'disclosure_refused', 'unsupported', message);
}

function badUrl(message: string): never {
  throw new PassageSectionError(400, 'invalid_section_url', 'question', message);
}

function configChanged(message: string): never {
  throw new PassageSectionError(409, 'configuration_changed', 'question', message);
}

function notFound(message = 'The requested passage section was not found.'): never {
  throw new PassageSectionError(404, 'search_not_indexed', 'missing', message);
}

function unsupported(message: string): never {
  throw new PassageSectionError(501, 'search_not_supported', 'unsupported', message);
}

function unavailable(message: string): never {
  throw new PassageSectionError(503, 'search_unavailable', 'broken', message);
}

function checkAudienceObject(value: unknown, maxDepth = 8): void {
  const seen = new WeakSet<object>();
  const walk = (node: unknown, depth: number): void => {
    if (node === null || typeof node !== 'object') return;
    if (depth > maxDepth) forbidden();
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const rec = node as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (key === 'audienceScope' || key === 'audience_scope') {
        const scope = rec[key];
        if (scope !== undefined && scope !== null && scope !== '' && scope !== 'public') {
          forbidden();
        }
      } else if (key.toLowerCase() === 'visibility_rank') {
        const rank = rec[key];
        if (Array.isArray(rank)) {
          if (rank.length === 0 || rank.some((v) => !Object.is(v, 0) && v !== '0')) forbidden();
        } else if (!Object.is(rank, 0) && rank !== '0') {
          forbidden();
        }
      } else if (rec[key] !== null && typeof rec[key] === 'object') {
        walk(rec[key], depth + 1);
      }
    }
  };
  walk(value, 0);
}

function validateSafeR2Key(raw: unknown, label: string, { allowTrailingSlash = false } = {}): string {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim()) {
    unavailable(`Invalid R2 key for ${label}.`);
  }
  if (
    raw.startsWith('/') ||
    raw.includes('\\') ||
    raw.includes(':') ||
    CONTROL_CHAR_RE.test(raw) ||
    /[?#]/.test(raw) ||
    ENCODED_PATH_BAD_RE.test(raw)
  ) {
    unavailable(`Unsafe R2 key for ${label}.`);
  }
  const body = allowTrailingSlash && raw.endsWith('/') ? raw.slice(0, -1) : raw;
  if (!body || body.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    unavailable(`Unsafe path segment in R2 key for ${label}.`);
  }
  return raw;
}

function resolveRelativeKey(prefix: string, rawKey: string, label: string): string {
  const key = validateSafeR2Key(rawKey, label);
  if (!prefix) return key;
  const cleanPrefix = validateSafeR2Key(prefix, `${label} prefix`, { allowTrailingSlash: true });
  const dir = cleanPrefix.endsWith('/') ? cleanPrefix : `${cleanPrefix}/`;
  if (key === dir.slice(0, -1) || key.startsWith(dir)) return key;
  return `${dir}${key}`;
}

function dirOfKey(key: string): string {
  const idx = key.lastIndexOf('/');
  return idx >= 0 ? key.slice(0, idx + 1) : '';
}

function readU64AsSafeInt(dv: DataView, offset: number, label: string): number {
  const lo = dv.getUint32(offset, true);
  const hi = dv.getUint32(offset + 4, true);
  const val = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(val) || val < 0) {
    unavailable(`${label} exceeds safe integer range.`);
  }
  return val;
}

function decodeStrictUtf8(bytes: Uint8Array, label: string): string {
  try {
    return UTF8_DECODER_FATAL.decode(bytes);
  } catch {
    unavailable(`Invalid UTF-8 in ${label}.`);
  }
}

function parseStrictJsonObject(bytes: Uint8Array, label: string): Record<string, unknown> {
  const text = decodeStrictUtf8(bytes, label);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    unavailable(`Invalid JSON in ${label}.`);
  }
  if (!isRecord(parsed)) unavailable(`${label} must be a JSON object.`);
  return parsed;
}

function normalizeSha256Hex(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const m = SHA256_HEX_RE.exec(raw.trim());
  return m ? m[1]!.toLowerCase() : undefined;
}

async function sha256HexOfUtf8(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(text));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i]!.toString(16).padStart(2, '0');
  return hex;
}

async function readObjectBytesBounded(
  obj: PassageSectionBucketObject,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  if (obj.body && typeof obj.body.getReader === 'function') {
    const reader = obj.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array)) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          unavailable(`${label} exceeds ${maxBytes}-byte safety limit.`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let pos = 0;
    for (const chunk of chunks) {
      out.set(chunk, pos);
      pos += chunk.byteLength;
    }
    return out;
  }
  if (typeof obj.arrayBuffer === 'function') {
    const buf = await obj.arrayBuffer();
    if (buf.byteLength > maxBytes) unavailable(`${label} exceeds ${maxBytes}-byte safety limit.`);
    return new Uint8Array(buf);
  }
  unavailable(`${label} is unreadable.`);
}

async function readR2Range(
  bucket: PassageSectionBucket,
  key: string,
  offset: number,
  length: number,
  label: string,
  { allowTailClamp = false, maxBytes = MAX_PLANE_HEADER_BYTES } = {},
): Promise<{ bytes: Uint8Array; size: number | null }> {
  if (!isSafeNonNegInt(offset) || !isSafeNonNegInt(length) || length === 0) {
    unavailable(`Invalid range request for ${label}.`);
  }
  if (length > maxBytes) {
    unavailable(`Requested range for ${label} exceeds ${maxBytes}-byte cap.`);
  }
  const obj = await bucket.get(key, { range: { offset, length } });
  if (!obj) notFound(`Missing passage asset for ${label}.`);
  const bytes = await readObjectBytesBounded(obj, length, label);
  if (!allowTailClamp && bytes.byteLength !== length) {
    unavailable(`Short R2 range read for ${label}: got ${bytes.byteLength}, expected ${length}.`);
  }
  const size = isSafeNonNegInt(obj.size) ? obj.size : null;
  return { bytes, size };
}

function getSectionBlock(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  if (isRecord(value.section)) return value.section;
  if (isRecord(value.sections)) return value.sections;
  if (isRecord(value.text) && (typeof value.text.metaKey === 'string' || typeof value.text.textMetaKey === 'string')) {
    return value;
  }
  if (typeof value.textMetaKey === 'string' && value.textMetaKey.trim().length > 0) {
    return value;
  }
  return null;
}

/** Synchronous check used by `capabilitiesPayload` to detect passage section config (inline or `sectionReady: true`). */
export function hasPassageSectionConfig(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (
    typeof value.manifestKey === 'string' &&
    value.manifestKey.trim().length > 0 &&
    value.sectionReady === true
  ) {
    return true;
  }
  const block = getSectionBlock(value);
  if (!block) return false;
  const hasTextMeta =
    (typeof block.textMetaKey === 'string' && block.textMetaKey.trim().length > 0) ||
    (isRecord(block.text) &&
      typeof (block.text.textMetaKey ?? block.text.metaKey) === 'string' &&
      String(block.text.textMetaKey ?? block.text.metaKey).trim().length > 0);
  if (!hasTextMeta) return false;
  const hasDocIdMap =
    (typeof block.docIdMapKey === 'string' && block.docIdMapKey.trim().length > 0) ||
    (typeof value.docIdMapKey === 'string' && value.docIdMapKey.trim().length > 0);
  const hasDocIdFormat = block.idFormat === 'doc_id';
  const hasExactDataset =
    (typeof block.exactKeysDataset === 'string' && block.exactKeysDataset.trim().length > 0) ||
    (typeof value.exactKeysDataset === 'string' && value.exactKeysDataset.trim().length > 0);
  return hasDocIdMap || hasDocIdFormat || hasExactDataset;
}

function decodeQueryComponentStrict(raw: string): string {
  const plusAsSpace = raw.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(plusAsSpace);
  } catch {
    badUrl('Malformed percent-encoding in section URL.');
  }
}

function checkRawQueryDisclosure(queryStr: string): void {
  if (!queryStr) return;
  for (const part of queryStr.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const rawVal = eq >= 0 ? part.slice(eq + 1) : '';
    let key: string;
    let val: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
    } catch {
      continue;
    }
    if ((key === 'audienceScope' || key === 'audience_scope') && val !== 'public') {
      forbidden();
    }
    if (key.toLowerCase() === 'visibility_rank' && val !== '0') {
      forbidden();
    }
  }
}

function parseSourceSegments(raw: string, rangeStart: number, rangeEnd: number): SourceSegment[] {
  const parts = raw.split(',');
  if (parts.length === 0 || parts.length > MAX_SOURCE_SEGMENTS) {
    badUrl('Invalid markSegments list.');
  }
  const out: SourceSegment[] = [];
  let prevEnd = rangeStart;
  for (const part of parts) {
    const m = /^([0-9]{1,9})-([0-9]{1,9})$/.exec(part);
    if (!m) badUrl('Invalid markSegments entry.');
    const s = Number(m[1]);
    const e = Number(m[2]);
    if (
      !Number.isSafeInteger(s) ||
      !Number.isSafeInteger(e) ||
      s < prevEnd ||
      e <= s ||
      e > rangeEnd
    ) {
      badUrl('markSegments must be non-overlapping and within [start, end].');
    }
    out.push({ start: s, end: e });
    prevEnd = e;
  }
  return out;
}

/**
 * Strictly validates a local SpicyEngine-compatible section URL (`/page?...`, `/passage?...`, `/v1/record?...`).
 * Throws `403 disclosure_refused` before `400 invalid_section_url` on non-public audience or visibility_rank params.
 */
export function parsePassageSectionUrl(rawUrl: unknown): ParsedPassageSectionUrl {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > MAX_SECTION_URL_CHARS) {
    badUrl('Section URL must be a non-empty bounded string.');
  }
  const qIdxPre = rawUrl.indexOf('?');
  if (qIdxPre >= 0) {
    const hashIdx = rawUrl.indexOf('#', qIdxPre);
    checkRawQueryDisclosure(hashIdx >= 0 ? rawUrl.slice(qIdxPre + 1, hashIdx) : rawUrl.slice(qIdxPre + 1));
  }
  if (CONTROL_CHAR_RE.test(rawUrl) || rawUrl.includes('\\') || rawUrl.includes('#')) {
    badUrl('Section URL contains disallowed control, backslash, or fragment characters.');
  }
  if (SCHEME_RE.test(rawUrl) || rawUrl.startsWith('//') || !rawUrl.startsWith('/')) {
    badUrl('Section URL must be a local path starting with /.');
  }
  const qIdx = rawUrl.indexOf('?');
  if (qIdx < 0 || qIdx === rawUrl.length - 1) {
    badUrl('Section URL must include query parameters.');
  }
  const pathname = rawUrl.slice(0, qIdx);
  if (ENCODED_PATH_BAD_RE.test(pathname) || !SECTION_PATHS.has(pathname)) {
    badUrl('Section URL path must be /page, /passage, or /v1/record.');
  }
  const queryStr = rawUrl.slice(qIdx + 1);
  const pairs = queryStr.split('&');
  if (pairs.length === 0 || pairs.length > MAX_QUERY_FIELDS) {
    badUrl('Section URL has an invalid number of query parameters.');
  }
  const params = new Map<string, string>();
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0 || eq === pair.length - 1) {
      badUrl('Section URL parameters must have non-empty keys and values.');
    }
    const key = decodeQueryComponentStrict(pair.slice(0, eq));
    const val = decodeQueryComponentStrict(pair.slice(eq + 1));
    if (!key || !val || FORBIDDEN_KEYS.has(key) || params.has(key)) {
      badUrl('Section URL parameters must be unique and non-empty.');
    }
    if (CONTROL_CHAR_RE.test(key) || CONTROL_CHAR_RE.test(val)) {
      badUrl('Section URL parameter contains control characters.');
    }
    params.set(key, val);
  }

  const required = new Set<string>(['id', 'configVersion']);
  const optional = new Set<string>(['collection']);
  const pinned = params.has('edition') || params.has('sha256');
  if (pathname === '/page') {
    required.add('page');
    required.add('field');
    optional.add('at');
    optional.add('match');
    if (pinned) {
      required.add('edition');
      required.add('sha256');
      required.add('at');
      required.add('match');
    }
  } else if (pathname === '/passage') {
    if (!pinned) badUrl('/passage URLs require edition and sha256 pins.');
    for (const key of ['edition', 'sha256', 'field', 'start', 'end', 'match']) required.add(key);
    optional.add('markSegments');
  }

  for (const key of required) {
    if (!params.has(key)) badUrl(`Section URL missing required parameter '${key}'.`);
  }
  for (const key of params.keys()) {
    if (!required.has(key) && !optional.has(key)) {
      badUrl(`Section URL contains unsupported parameter '${key}'.`);
    }
  }

  const id = params.get('id')!;
  if (id !== id.trim() || id.length > 512 || id.split('/').some((seg) => seg === '..')) {
    badUrl('Invalid document id.');
  }
  const configVersion = params.get('configVersion')!;
  if (configVersion !== configVersion.trim() || configVersion.length > 256) {
    badUrl('Invalid configVersion.');
  }
  const collection = params.get('collection');
  if (collection !== undefined && !COLLECTION_RE.test(collection)) {
    badUrl('Invalid collection name.');
  }
  const field = params.get('field');
  if (field !== undefined && (field !== field.trim() || field.length > 256 || FORBIDDEN_KEYS.has(field))) {
    badUrl('Invalid field name.');
  }

  let edition: string | undefined;
  let sha256: string | undefined;
  if (pinned) {
    edition = params.get('edition')!;
    if (edition !== edition.trim() || edition.length > 256) badUrl('Invalid edition pin.');
    const normalizedSha = normalizeSha256Hex(params.get('sha256')!);
    if (!normalizedSha) badUrl('Invalid sha256 pin.');
    sha256 = normalizedSha;
  }

  const result: ParsedPassageSectionUrl = {
    rawUrl,
    path: pathname as ParsedPassageSectionUrl['path'],
    id,
    configVersion,
    ...(collection !== undefined ? { collection } : {}),
    ...(field !== undefined ? { field } : {}),
    ...(edition !== undefined ? { edition } : {}),
    ...(sha256 !== undefined ? { sha256 } : {}),
    pinned,
  };

  if (pathname === '/page') {
    const rawPage = params.get('page')!;
    if (!ASCII_DIGITS_RE.test(rawPage) || rawPage.length > 8) badUrl('Invalid physical page.');
    const pageNum = Number(rawPage);
    if (!Number.isSafeInteger(pageNum) || pageNum < 1) badUrl('Invalid physical page.');
    result.page = pageNum;
    const hasAt = params.has('at');
    const hasMatch = params.has('match');
    if (hasAt !== hasMatch) badUrl('A quoted section needs both byte position at and match text.');
    if (hasMatch) {
      const rawAt = params.get('at')!;
      if (!ASCII_DIGITS_RE.test(rawAt) || rawAt.length > 8) badUrl('Invalid quote byte offset.');
      const atNum = Number(rawAt);
      if (!Number.isSafeInteger(atNum) || atNum < 0) badUrl('Invalid quote byte offset.');
      const match = params.get('match')!;
      if (Array.from(match).length > MAX_QUOTE_CHARS) badUrl('Quote text exceeds maximum length.');
      result.at = atNum;
      result.match = match;
    }
  } else if (pathname === '/passage') {
    const rawStart = params.get('start')!;
    const rawEnd = params.get('end')!;
    if (
      !ASCII_DIGITS_RE.test(rawStart) ||
      rawStart.length > 9 ||
      !ASCII_DIGITS_RE.test(rawEnd) ||
      rawEnd.length > 9
    ) {
      badUrl('Invalid passage range.');
    }
    const start = Number(rawStart);
    const end = Number(rawEnd);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
      badUrl('Invalid passage range.');
    }
    const match = params.get('match')!;
    if (Array.from(match).length > MAX_QUOTE_CHARS) badUrl('Quote text exceeds maximum length.');
    result.start = start;
    result.end = end;
    result.match = match;
    const rawSegments = params.get('markSegments');
    if (rawSegments !== undefined) {
      result.markSegments = parseSourceSegments(rawSegments, start, end);
    }
  }

  return result;
}

async function resolvePassageManifest(
  bucket: PassageSectionBucket,
  manifest: Record<string, unknown>,
  catalogName: string,
): Promise<{ config: ResolvedSectionConfig | null }> {
  const rawPassages = manifest.passages;
  if (!rawPassages) return { config: null };
  let basePrefix = '';
  let sourceObj: Record<string, unknown> = {};

  if (typeof rawPassages === 'string') {
    const key = validateSafeR2Key(rawPassages, 'manifest.passages');
    const obj = await bucket.get(key);
    if (!obj) notFound('Passage manifest not found.');
    const bytes = await readObjectBytesBounded(obj, MAX_SECTION_MANIFEST_BYTES, 'passage_manifest.json');
    sourceObj = parseStrictJsonObject(bytes, 'passage_manifest.json');
    checkAudienceObject(sourceObj);
    basePrefix = dirOfKey(key);
  } else if (isRecord(rawPassages)) {
    checkAudienceObject(rawPassages);
    if (typeof rawPassages.manifestKey === 'string' && rawPassages.manifestKey.trim()) {
      const key = validateSafeR2Key(rawPassages.manifestKey, 'manifest.passages.manifestKey');
      const obj = await bucket.get(key);
      if (!obj) notFound('Passage manifest not found.');
      const bytes = await readObjectBytesBounded(obj, MAX_SECTION_MANIFEST_BYTES, 'passage_manifest.json');
      const loaded = parseStrictJsonObject(bytes, 'passage_manifest.json');
      checkAudienceObject(loaded);
      sourceObj = { ...loaded, ...rawPassages };
      basePrefix =
        typeof rawPassages.prefix === 'string' && rawPassages.prefix.trim()
          ? rawPassages.prefix.trim()
          : dirOfKey(key);
    } else {
      sourceObj = rawPassages;
      if (typeof rawPassages.prefix === 'string' && rawPassages.prefix.trim()) {
        basePrefix = rawPassages.prefix.trim();
      } else if (typeof rawPassages.index === 'string' && /^[0-9a-f]{64}$/.test(rawPassages.index)) {
        basePrefix = `${catalogName}/${rawPassages.index}/`;
      }
    }
  } else {
    return { config: null };
  }

  const block = getSectionBlock(sourceObj);
  if (!block) return { config: null };
  checkAudienceObject(block);

  const prefix =
    typeof block.prefix === 'string' && block.prefix.trim() ? block.prefix.trim() : basePrefix;
  const textBlock = isRecord(block.text) ? block.text : null;
  if (textBlock) checkAudienceObject(textBlock);

  const rawTextMeta =
    (typeof block.textMetaKey === 'string' && block.textMetaKey) ||
    (textBlock && typeof textBlock.textMetaKey === 'string' && textBlock.textMetaKey) ||
    (textBlock && typeof textBlock.metaKey === 'string' && textBlock.metaKey) ||
    null;
  if (!rawTextMeta) return { config: null };
  const textMetaKey = resolveRelativeKey(prefix, rawTextMeta, 'textMetaKey');

  const rawTextFrames =
    (typeof block.textFramesKey === 'string' && block.textFramesKey) ||
    (textBlock && typeof textBlock.textFramesKey === 'string' && textBlock.textFramesKey) ||
    (textBlock && typeof textBlock.framesKey === 'string' && textBlock.framesKey) ||
    null;
  const textFramesKey = rawTextFrames
    ? resolveRelativeKey(prefix, rawTextFrames, 'textFramesKey')
    : null;

  const rawPageOffsets =
    (typeof block.pageOffsetsKey === 'string' && block.pageOffsetsKey) ||
    (typeof block.pageOffsets === 'string' && block.pageOffsets) ||
    (isRecord(block.pageOffsets) && typeof block.pageOffsets.key === 'string' && block.pageOffsets.key) ||
    (typeof sourceObj.pageOffsetsKey === 'string' && sourceObj.pageOffsetsKey) ||
    null;
  const pageOffsetsKey = rawPageOffsets
    ? resolveRelativeKey(prefix, rawPageOffsets, 'pageOffsetsKey')
    : null;

  const rawExactMeta =
    (typeof block.exactKeysMetaKey === 'string' && block.exactKeysMetaKey) ||
    (typeof sourceObj.exactKeysMetaKey === 'string' && sourceObj.exactKeysMetaKey) ||
    null;
  const exactKeysMetaKey = rawExactMeta
    ? resolveRelativeKey(prefix, rawExactMeta, 'exactKeysMetaKey')
    : null;

  const rawExactPrefix =
    (typeof block.exactKeysPrefix === 'string' && block.exactKeysPrefix) ||
    (typeof sourceObj.exactKeysPrefix === 'string' && sourceObj.exactKeysPrefix) ||
    null;
  const exactKeysPrefix = rawExactPrefix
    ? resolveRelativeKey(prefix, rawExactPrefix, 'exactKeysPrefix')
    : null;

  const rawExactDataset =
    (typeof block.exactKeysDataset === 'string' && block.exactKeysDataset.trim()) ||
    (typeof sourceObj.exactKeysDataset === 'string' && sourceObj.exactKeysDataset.trim()) ||
    null;
  const rawExactIndexName =
    (typeof block.exactKeysIndexName === 'string' && block.exactKeysIndexName.trim()) ||
    (typeof sourceObj.exactKeysIndexName === 'string' && sourceObj.exactKeysIndexName.trim()) ||
    null;
  const rawDocIdField =
    (typeof block.docIdField === 'string' && block.docIdField.trim()) ||
    (typeof sourceObj.docIdField === 'string' && sourceObj.docIdField.trim()) ||
    null;
  if (rawDocIdField && FORBIDDEN_KEYS.has(rawDocIdField)) {
    unavailable('Forbidden docIdField in passage section manifest.');
  }

  const rawDocIdMap =
    (typeof block.docIdMapKey === 'string' && block.docIdMapKey) ||
    (typeof sourceObj.docIdMapKey === 'string' && sourceObj.docIdMapKey) ||
    null;
  const docIdMapKey = rawDocIdMap ? resolveRelativeKey(prefix, rawDocIdMap, 'docIdMapKey') : null;

  const citBlock = isRecord(block.citations)
    ? block.citations
    : isRecord(sourceObj.citations)
      ? sourceObj.citations
      : null;
  if (citBlock) checkAudienceObject(citBlock);

  const rawCitMeta =
    (typeof block.citationsMetaKey === 'string' && block.citationsMetaKey) ||
    (citBlock && typeof citBlock.metaKey === 'string' && citBlock.metaKey) ||
    null;
  const rawCitDocMap =
    (typeof block.citationsDocMapKey === 'string' && block.citationsDocMapKey) ||
    (citBlock && typeof citBlock.docMapKey === 'string' && citBlock.docMapKey) ||
    null;
  let citations: ResolvedCitationsConfig | null = null;
  if (rawCitMeta && rawCitDocMap) {
    const rawCitFrames =
      (typeof block.citationsFramesKey === 'string' && block.citationsFramesKey) ||
      (citBlock && typeof citBlock.framesKey === 'string' && citBlock.framesKey) ||
      null;
    const rawEntries = block.citationsDocMapEntries ?? citBlock?.docMapEntries;
    citations = {
      metaKey: resolveRelativeKey(prefix, rawCitMeta, 'citationsMetaKey'),
      framesKey: rawCitFrames
        ? resolveRelativeKey(prefix, rawCitFrames, 'citationsFramesKey')
        : null,
      docMapKey: resolveRelativeKey(prefix, rawCitDocMap, 'citationsDocMapKey'),
      ...(isSafeNonNegInt(rawEntries) ? { docMapEntries: rawEntries } : {}),
    };
  }

  const releaseId =
    (typeof block.releaseId === 'string' && block.releaseId.trim()) ||
    (typeof block.release_id === 'string' && block.release_id.trim()) ||
    (typeof sourceObj.releaseId === 'string' && sourceObj.releaseId.trim()) ||
    (typeof sourceObj.release_id === 'string' && sourceObj.release_id.trim()) ||
    null;
  const configVersion =
    (typeof block.configVersion === 'string' && block.configVersion.trim()) ||
    (typeof sourceObj.configVersion === 'string' && sourceObj.configVersion.trim()) ||
    null;
  const rawMaxChars = block.maxSectionChars;
  const maxSectionChars =
    typeof rawMaxChars === 'number' &&
    Number.isSafeInteger(rawMaxChars) &&
    rawMaxChars >= 256 &&
    rawMaxChars <= 64_000
      ? rawMaxChars
      : SECTION_CHARS;
  const idFormat = block.idFormat === 'doc_id' ? 'doc_id' : 'external';
  const defaultField =
    typeof block.defaultField === 'string' && block.defaultField.trim()
      ? block.defaultField.trim()
      : null;

  return {
    config: {
      textMetaKey,
      textFramesKey,
      pageOffsetsKey,
      exactKeysMetaKey,
      exactKeysPrefix,
      exactKeysDataset: rawExactDataset,
      exactKeysIndexName: rawExactIndexName,
      docIdField: rawDocIdField,
      docIdMapKey,
      idFormat,
      defaultField,
      citations,
      releaseId,
      configVersion,
      maxSectionChars,
    },
  };
}

type FstxMeta = {
  numDocs: number;
  docsPerFrame: number;
  numFrames: number;
  frameOffsetsStart: number;
  framesBase: number;
  framesExternal: string | null;
};

function fstxHeaderEnd(prefix: Uint8Array, label: string): number {
  if (prefix.byteLength < 16 || decodeStrictUtf8(prefix.subarray(0, 8), label) !== 'FSTX0001') {
    unavailable(`Invalid FSTX0001 magic in ${label}.`);
  }
  const dv = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  const headerLen = readU64AsSafeInt(dv, 8, `${label} header length`);
  if (headerLen === 0 || headerLen > MAX_PLANE_HEADER_BYTES) {
    unavailable(`Invalid FSTX0001 header length in ${label}.`);
  }
  return 16 + headerLen;
}

async function readFstxMeta(
  bucket: PassageSectionBucket,
  metaKey: string,
  label: string,
): Promise<FstxMeta> {
  let { bytes, size } = await readR2Range(bucket, metaKey, 0, HEADER_PROBE_BYTES, label, {
    allowTailClamp: true,
  });
  const end = fstxHeaderEnd(bytes, label);
  if (end > bytes.byteLength) {
    ({ bytes, size } = await readR2Range(bucket, metaKey, 0, end, label, {
      allowTailClamp: false,
      maxBytes: MAX_PLANE_HEADER_BYTES + 16,
    }));
  }
  if (size === null || !isSafeNonNegInt(size)) {
    unavailable(`Unable to determine FSTX0001 object size in ${label}.`);
  }
  const h = parseStrictJsonObject(bytes.subarray(16, end), `${label} header`);
  checkAudienceObject(h);
  if (h.schemaVersion !== '1' && h.schemaVersion !== '2') {
    unavailable(`Unsupported FSTX0001 schemaVersion in ${label}.`);
  }
  if (h.frameCodec !== 'deflate-raw') {
    unavailable(`Unsupported FSTX0001 frameCodec in ${label}.`);
  }
  if (
    (h.offsetEncoding ?? 'u64') !== 'u64' ||
    (h.docOrder ?? 'identity') !== 'identity' ||
    'frameChecksum' in h
  ) {
    unavailable(`Unsupported FSTX0001 encoding options in ${label}.`);
  }
  const numDocs = h.numDocs;
  const docsPerFrame = h.docsPerFrame;
  const numFrames = h.numFrames;
  if (
    !isSafeNonNegInt(numDocs) ||
    !isSafeNonNegInt(docsPerFrame) ||
    !isSafeNonNegInt(numFrames) ||
    docsPerFrame === 0 ||
    numFrames !== Math.ceil(numDocs / docsPerFrame)
  ) {
    unavailable(`FSTX0001 counts mismatch in ${label}.`);
  }
  const sections = isRecord(h.sections) ? h.sections : null;
  const fo = sections && isRecord(sections.frame_offsets_u64) ? sections.frame_offsets_u64 : null;
  if (
    !fo ||
    !isSafeNonNegInt(fo.offset) ||
    !isSafeNonNegInt(fo.nbytes) ||
    fo.nbytes !== (numFrames + 1) * 8 ||
    fo.offset < end ||
    (fo.offset & 63) !== 0 ||
    fo.offset + fo.nbytes > size
  ) {
    unavailable(`FSTX0001 frame_offsets_u64 mismatch in ${label}.`);
  }
  const framesExternal =
    typeof h.framesExternal === 'string' && h.framesExternal.trim() ? h.framesExternal.trim() : null;
  const inlineFrames = sections && isRecord(sections.frames) ? sections.frames : null;
  if (!framesExternal) {
    if (
      !inlineFrames ||
      !isSafeNonNegInt(inlineFrames.offset) ||
      inlineFrames.offset < end ||
      (inlineFrames.offset & 63) !== 0
    ) {
      unavailable(`FSTX0001 missing or unaligned frames section in ${label}.`);
    }
    if (inlineFrames.nbytes !== undefined) {
      if (!isSafeNonNegInt(inlineFrames.nbytes) || inlineFrames.offset + inlineFrames.nbytes > size) {
        unavailable(`FSTX0001 frames section out of bounds in ${label}.`);
      }
      if (
        fo.nbytes > 0 &&
        inlineFrames.nbytes > 0 &&
        Math.max(fo.offset, inlineFrames.offset) <
          Math.min(fo.offset + fo.nbytes, inlineFrames.offset + inlineFrames.nbytes)
      ) {
        unavailable(`FSTX0001 sections overlap in ${label}.`);
      }
    } else if (inlineFrames.offset < fo.offset + fo.nbytes) {
      unavailable(`FSTX0001 frames section overlaps frame_offsets_u64 in ${label}.`);
    }
  }
  return {
    numDocs,
    docsPerFrame,
    numFrames,
    frameOffsetsStart: fo.offset,
    framesBase: framesExternal ? 0 : (inlineFrames!.offset as number),
    framesExternal,
  };
}

async function inflateRawBounded(bytes: Uint8Array, label: string): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const pump = (async () => {
    await writer.write(bytes as BufferSource);
    await writer.close();
  })();
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_DECOMPRESSED_FRAME_BYTES) {
        pump.catch(() => {});
        await reader.cancel();
        unavailable(`Decompressed FSTX0001 frame in ${label} exceeds safety cap.`);
      }
      chunks.push(value);
    }
  } catch (err) {
    pump.catch(() => {});
    if (err instanceof PassageSectionError) throw err;
    unavailable(`Corrupt deflate-raw frame in ${label}.`);
  } finally {
    reader.releaseLock();
  }
  await pump.catch(() => {
    unavailable(`Corrupt deflate-raw stream in ${label}.`);
  });
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

function decodeFstxSlot(payload: Uint8Array, slot: number, expected: number, label: string): string {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let pos = 0;
  let count = 0;
  let target: [number, number] | null = null;
  while (pos < payload.byteLength) {
    if (pos + 4 > payload.byteLength) unavailable(`Truncated FSTX0001 length header in ${label}.`);
    const end = pos + 4 + dv.getUint32(pos, true);
    if (end > payload.byteLength) unavailable(`Truncated FSTX0001 slot payload in ${label}.`);
    if (count === slot) target = [pos + 4, end];
    count += 1;
    pos = end;
  }
  if (count !== expected || !target) {
    unavailable(`FSTX0001 frame doc count ${count} != expected ${expected} in ${label}.`);
  }
  return decodeStrictUtf8(payload.subarray(target[0], target[1]), label);
}

async function readFstxDocString(
  bucket: PassageSectionBucket,
  metaKey: string,
  framesKeyOverride: string | null,
  meta: FstxMeta,
  pos: number,
  label: string,
): Promise<string> {
  if (pos < 0 || pos >= meta.numDocs) notFound(`${label} document position out of range.`);
  const frame = Math.floor(pos / meta.docsPerFrame);
  const slot = pos % meta.docsPerFrame;
  const expected = Math.min(meta.docsPerFrame, meta.numDocs - frame * meta.docsPerFrame);
  const { bytes: offBytes } = await readR2Range(
    bucket,
    metaKey,
    meta.frameOffsetsStart + frame * 8,
    16,
    `${label} frame offsets`,
  );
  const dv = new DataView(offBytes.buffer, offBytes.byteOffset, offBytes.byteLength);
  const start = readU64AsSafeInt(dv, 0, `${label} frame start`);
  const end = readU64AsSafeInt(dv, 8, `${label} frame end`);
  if (end <= start) unavailable(`FSTX0001 frame offsets invalid in ${label}.`);
  const len = end - start;
  if (len > MAX_COMPRESSED_FRAME_BYTES) unavailable(`Compressed frame in ${label} exceeds cap.`);
  const framesKey =
    framesKeyOverride ??
    (meta.framesExternal ? resolveRelativeKey(dirOfKey(metaKey), meta.framesExternal, `${label} framesExternal`) : metaKey);
  const { bytes: compressed } = await readR2Range(
    bucket,
    framesKey,
    meta.framesBase + start,
    len,
    `${label} frame`,
    { maxBytes: MAX_COMPRESSED_FRAME_BYTES },
  );
  const inflated = await inflateRawBounded(compressed, label);
  return decodeFstxSlot(inflated, slot, expected, label);
}

function validateSectionDesc(
  sections: Record<string, unknown>,
  name: string,
  minOffset: number,
  fileSize: number,
  label: string,
): { offset: number; nbytes: number } {
  const sec = sections[name];
  if (!isRecord(sec) || !isSafeNonNegInt(sec.offset) || !isSafeNonNegInt(sec.nbytes)) {
    unavailable(`${label} invalid section '${name}'.`);
  }
  if (sec.offset < minOffset || (sec.offset & 63) !== 0 || sec.offset + sec.nbytes > fileSize) {
    unavailable(`${label} section '${name}' out of bounds or unaligned.`);
  }
  return { offset: sec.offset, nbytes: sec.nbytes };
}

async function readFspgPageOffsets(
  bucket: PassageSectionBucket,
  pageOffsetsKey: string,
  docId: number,
  expectedNumDocs: number,
): Promise<number[]> {
  let { bytes, size } = await readR2Range(bucket, pageOffsetsKey, 0, HEADER_PROBE_BYTES, 'FSPG0001', {
    allowTailClamp: true,
  });
  if (bytes.byteLength < 16 || decodeStrictUtf8(bytes.subarray(0, 8), 'FSPG0001') !== 'FSPG0001') {
    unavailable('Invalid FSPG0001 magic.');
  }
  const headDv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = readU64AsSafeInt(headDv, 8, 'FSPG0001 header length');
  const hdrEnd = 16 + headerLen;
  if (headerLen === 0 || headerLen > MAX_PLANE_HEADER_BYTES) {
    unavailable('Invalid FSPG0001 header length.');
  }
  if (hdrEnd > bytes.byteLength) {
    ({ bytes, size } = await readR2Range(bucket, pageOffsetsKey, 0, hdrEnd, 'FSPG0001 header', {
      allowTailClamp: false,
      maxBytes: MAX_PLANE_HEADER_BYTES + 16,
    }));
  }
  const hdr = parseStrictJsonObject(bytes.subarray(16, hdrEnd), 'FSPG0001 header');
  checkAudienceObject(hdr);
  const numDocs = hdr.numDocs;
  if (!isSafeNonNegInt(numDocs) || numDocs !== expectedNumDocs) {
    unavailable('FSPG0001 numDocs disagrees with text container.');
  }
  if (docId < 0 || docId >= numDocs) notFound('Document not present in page offsets.');
  if (size === null || !isSafeNonNegInt(size)) {
    unavailable('Unable to determine FSPG0001 object size.');
  }
  const fileSize = size;
  const sections = isRecord(hdr.sections) ? hdr.sections : null;
  if (!sections) unavailable('FSPG0001 missing sections.');
  const offSec = validateSectionDesc(sections, 'offsets_u64', hdrEnd, fileSize, 'FSPG0001');
  const pgSec = validateSectionDesc(sections, 'pages_i32', hdrEnd, fileSize, 'FSPG0001');
  if (
    offSec.nbytes > 0 &&
    pgSec.nbytes > 0 &&
    Math.max(offSec.offset, pgSec.offset) < Math.min(offSec.offset + offSec.nbytes, pgSec.offset + pgSec.nbytes)
  ) {
    unavailable('FSPG0001 sections overlap.');
  }
  if (offSec.nbytes !== (numDocs + 1) * 8 || pgSec.nbytes % 4 !== 0) {
    unavailable('FSPG0001 section sizes invalid.');
  }
  const pagesCount = pgSec.nbytes / 4;
  const { bytes: pairBytes } = await readR2Range(
    bucket,
    pageOffsetsKey,
    offSec.offset + docId * 8,
    16,
    'FSPG0001 offset pair',
  );
  const pairDv = new DataView(pairBytes.buffer, pairBytes.byteOffset, pairBytes.byteLength);
  const s0 = readU64AsSafeInt(pairDv, 0, 'FSPG0001 offset start');
  const s1 = readU64AsSafeInt(pairDv, 8, 'FSPG0001 offset end');
  if (s0 > s1 || s1 > pagesCount) unavailable('Corrupt FSPG0001 offset pair.');
  if (s0 === s1) notFound('Document has no physical page offsets.');
  if (s1 - s0 > MAX_PAGE_OFFSETS_PER_DOC) {
    unavailable(`FSPG0001 document page count ${s1 - s0} exceeds cap ${MAX_PAGE_OFFSETS_PER_DOC}.`);
  }
  const { bytes: pgBytes } = await readR2Range(
    bucket,
    pageOffsetsKey,
    pgSec.offset + s0 * 4,
    (s1 - s0) * 4,
    'FSPG0001 page offsets',
  );
  const pgDv = new DataView(pgBytes.buffer, pgBytes.byteOffset, pgBytes.byteLength);
  const count = pgBytes.byteLength / 4;
  const out: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const val = pgDv.getInt32(i * 4, true);
    if (val < 0 || (i === 0 && val !== 0) || (i > 0 && val < out[i - 1]!)) {
      unavailable('Corrupt FSPG0001 page offset ordering.');
    }
    out[i] = val;
  }
  return out;
}

async function probeExactKeysAudience(
  bucket: PassageSectionBucket,
  exactKeysMetaKey: string,
): Promise<void> {
  const { bytes } = await readR2Range(bucket, exactKeysMetaKey, 0, HEADER_PROBE_BYTES, 'FSEK header', {
    allowTailClamp: true,
  });
  if (bytes.byteLength < 16) return;
  const magic = decodeStrictUtf8(bytes.subarray(0, 8), 'FSEK header');
  if (magic !== 'FSEK0002' && magic !== 'FSEK0001') return;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = readU64AsSafeInt(dv, 8, 'FSEK header length');
  if (headerLen === 0 || headerLen > MAX_PLANE_HEADER_BYTES) return;
  let full = bytes;
  if (16 + headerLen > full.byteLength) {
    ({ bytes: full } = await readR2Range(bucket, exactKeysMetaKey, 0, 16 + headerLen, 'FSEK header', {
      allowTailClamp: false,
      maxBytes: MAX_PLANE_HEADER_BYTES + 16,
    }));
  }
  const hdr = parseStrictJsonObject(full.subarray(16, 16 + headerLen), 'FSEK header');
  checkAudienceObject(hdr);
}

async function resolveDocIdFromMap(
  bucket: PassageSectionBucket,
  docIdMapKey: string,
  id: string,
): Promise<number | null> {
  const obj = await bucket.get(docIdMapKey);
  if (!obj) notFound('docId map not found.');
  const bytes = await readObjectBytesBounded(obj, MAX_DOC_ID_MAP_BYTES, 'docId map');
  const text = decodeStrictUtf8(bytes, 'docId map');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    unavailable('Invalid JSON in docId map.');
  }
  if (Array.isArray(parsed)) {
    const idx = parsed.indexOf(id);
    return idx >= 0 && idx <= 0xffffffff ? idx : null;
  }
  if (isRecord(parsed)) {
    checkAudienceObject(parsed, 2);
    const mapSource = isRecord(parsed.map) ? parsed.map : isRecord(parsed.ids) ? parsed.ids : parsed;
    if (!Object.prototype.hasOwnProperty.call(mapSource, id)) return null;
    const raw = mapSource[id];
    return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && raw <= 0xffffffff
      ? raw
      : null;
  }
  unavailable('docId map must be a JSON object or array.');
}

function binarySearchU32Slice(bytes: Uint8Array, base: number, target: number): number | null {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let lo = 0;
  let hi = Math.floor(bytes.byteLength / 4);
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const val = dv.getUint32(mid * 4, true);
    if (val < target) lo = mid + 1;
    else if (val > target) hi = mid;
    else return base + mid;
  }
  return null;
}

async function lookupCitationPosition(
  bucket: PassageSectionBucket,
  cfg: ResolvedCitationsConfig,
  docId: number,
  docIdBound: number,
): Promise<number | null> {
  let total = cfg.docMapEntries;
  if (total === undefined) {
    const probe = await readR2Range(bucket, cfg.docMapKey, 0, 4, 'citations_doc_map.u32', {
      allowTailClamp: true,
    });
    if (probe.size === null || probe.size % 4 !== 0) {
      unavailable('Unable to determine citations_doc_map.u32 entry count.');
    }
    total = probe.size / 4;
  }
  if (total === 0) return null;
  if (total * 4 <= MAX_DOC_MAP_WHOLE_BYTES) {
    const { bytes } = await readR2Range(
      bucket,
      cfg.docMapKey,
      0,
      total * 4,
      'citations_doc_map.u32',
    );
    return binarySearchU32Slice(bytes, 0, docId);
  }
  let lo = 0;
  let hi = total;
  const width = Math.min(MAX_DOC_MAP_WINDOW_ENTRIES, total);
  for (let probe = 0; probe < MAX_DOC_MAP_PROBES && lo < hi; probe++) {
    const center =
      probe === 0 && docIdBound > 0
        ? Math.floor((docId / docIdBound) * total)
        : Math.floor((lo + hi) / 2);
    const start = Math.max(lo, Math.min(center - Math.floor(width / 2), hi - width));
    const end = Math.min(start + width, hi);
    const { bytes } = await readR2Range(
      bucket,
      cfg.docMapKey,
      start * 4,
      (end - start) * 4,
      'citations_doc_map.u32 window',
    );
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const first = dv.getUint32(0, true);
    const last = dv.getUint32((end - start - 1) * 4, true);
    if (docId < first) {
      hi = start;
    } else if (docId > last) {
      lo = end;
    } else {
      return binarySearchU32Slice(bytes, start, docId);
    }
  }
  return null;
}

async function readDocCitations(
  bucket: PassageSectionBucket,
  cfg: ResolvedCitationsConfig,
  docId: number,
  docIdBound: number,
): Promise<{
  source_field: string | null;
  text_sha256: string | null;
  page: number | null;
  citations: unknown[];
} | null> {
  const meta = await readFstxMeta(bucket, cfg.metaKey, 'citations.fstx');
  const pos = await lookupCitationPosition(bucket, cfg, docId, docIdBound);
  if (pos === null) return null;
  const raw = await readFstxDocString(
    bucket,
    cfg.metaKey,
    cfg.framesKey,
    meta,
    pos,
    'citations.fstx',
  );
  let val: unknown;
  try {
    val = JSON.parse(raw);
  } catch {
    unavailable('Invalid citation record JSON.');
  }
  if (Array.isArray(val)) {
    const first = isRecord(val[0]) ? val[0] : null;
    if (first) checkAudienceObject(first);
    return {
      source_field: first && typeof first.source_field === 'string' ? first.source_field : null,
      text_sha256: first ? (normalizeSha256Hex(first.text_sha256) ?? null) : null,
      page: first && Number.isSafeInteger(first.page) ? (first.page as number) : null,
      citations: val,
    };
  }
  if (isRecord(val)) {
    checkAudienceObject(val);
    const list = Array.isArray(val.citations)
      ? val.citations
      : Array.isArray(val.citation_occurrences)
        ? val.citation_occurrences
        : [];
    return {
      source_field: typeof val.source_field === 'string' ? val.source_field : null,
      text_sha256: normalizeSha256Hex(val.text_sha256) ?? null,
      page: Number.isSafeInteger(val.page) ? (val.page as number) : null,
      citations: list,
    };
  }
  return null;
}

function bytesEqualAt(haystack: Uint8Array, offset: number, needle: Uint8Array): boolean {
  if (offset < 0 || offset + needle.byteLength > haystack.byteLength) return false;
  for (let i = 0; i < needle.byteLength; i++) {
    if (haystack[offset + i] !== needle[i]) return false;
  }
  return true;
}

function extractFieldText(
  record: Record<string, unknown>,
  field: string | undefined,
  defaultField: string | null,
): string | null {
  const fieldsMap = isRecord(record.fields) ? record.fields : null;
  if (field !== undefined) {
    if (fieldsMap && typeof fieldsMap[field] === 'string') return fieldsMap[field];
    if (typeof record[field] === 'string') return record[field];
    if ((field === 'text' || field === defaultField) && typeof record.text === 'string') {
      return record.text;
    }
    return null;
  }
  if (typeof record.text === 'string') return record.text;
  if (defaultField && fieldsMap && typeof fieldsMap[defaultField] === 'string') {
    return fieldsMap[defaultField];
  }
  if (defaultField && typeof record[defaultField] === 'string') return record[defaultField];
  if (typeof record.content === 'string') return record.content;
  if (typeof record.body === 'string') return record.body;
  return null;
}

function filterCitationsForWindow(
  items: unknown[],
  field: string | undefined,
  page: number | undefined,
  windowStart: number,
  windowEnd: number,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    checkAudienceObject(item);
    if (field && typeof item.source_field === 'string' && item.source_field !== field) continue;
    if (page !== undefined && Number.isSafeInteger(item.page) && item.page !== page) continue;
    const s = item.span_start;
    const e = item.span_end;
    if (typeof s === 'number' && typeof e === 'number' && Number.isSafeInteger(s) && Number.isSafeInteger(e)) {
      if (e <= windowStart || s >= windowEnd) continue;
    }
    out.push(item);
  }
  return out;
}

/**
 * Serves a single DDK passage/section read with strict disclosure gating, version/quote pins,
 * bounded Range reads, and `Cache-Control: public, max-age=3600, immutable` on verified public reads.
 */
export async function readPassageSection(options: {
  bucket: PassageSectionBucket;
  manifest: Record<string, unknown>;
  catalogName: string;
  rawUrl: unknown;
  envAudienceScope?: string;
  resolveExactKey?: (id: string, ctx: ExactKeyLookupContext) => Promise<number | null>;
}): Promise<PassageSectionResult> {
  // Gate 0: Fail closed with 403 disclosure_refused strictly BEFORE any R2 I/O.
  const envScope = options.envAudienceScope?.trim();
  if (envScope !== undefined && envScope !== '' && envScope !== 'public') forbidden();
  checkAudienceObject(options.manifest, 32);
  if (options.manifest.passages !== undefined) checkAudienceObject(options.manifest.passages, 8);
  const parsed = parsePassageSectionUrl(options.rawUrl);

  // Gate 1: Load passage manifest/section config.
  const { config } = await resolvePassageManifest(
    options.bucket,
    options.manifest,
    options.catalogName,
  );
  if (!config) unsupported('Passage section reading is not configured for this catalog.');

  // Gate 2: Fail closed 409 on configVersion / releaseId drift before reading text/page binaries.
  const expectedConfigVersion = config.configVersion ?? config.releaseId;
  if (expectedConfigVersion !== null && parsed.configVersion !== expectedConfigVersion) {
    configChanged('The cited search index changed; search again for a current citation.');
  }
  const configVersionVerified = expectedConfigVersion !== null;

  // Gate 3: Resolve external document ID -> internal uint32 docId.
  let docId: number | null = null;
  if (config.docIdMapKey) {
    docId = await resolveDocIdFromMap(options.bucket, config.docIdMapKey, parsed.id);
  } else if (config.exactKeysDataset) {
    if (config.exactKeysMetaKey) {
      await probeExactKeysAudience(options.bucket, config.exactKeysMetaKey);
    }
    if (!options.resolveExactKey) {
      unsupported('Exact-key resolver is unavailable for this passage section reader.');
    }
    docId = await options.resolveExactKey(parsed.id, {
      exactKeysDataset: config.exactKeysDataset,
      exactKeysIndexName: config.exactKeysIndexName,
      docIdField: config.docIdField,
    });
  } else if (config.idFormat === 'doc_id' && ASCII_DIGITS_RE.test(parsed.id)) {
    const num = Number(parsed.id);
    docId = Number.isSafeInteger(num) && num >= 0 && num <= 0xffffffff ? num : null;
  } else {
    unsupported('No document ID resolver is configured for passage section reading.');
  }
  if (docId === null || !Number.isSafeInteger(docId) || docId < 0 || docId > 0xffffffff) {
    notFound();
  }

  // Gate 4: Read single FSTX0001 text frame for docId.
  const textMeta = await readFstxMeta(options.bucket, config.textMetaKey, 'text.fstx');
  const rawDoc = await readFstxDocString(
    options.bucket,
    config.textMetaKey,
    config.textFramesKey,
    textMeta,
    docId,
    'text.fstx',
  );
  let record: Record<string, unknown>;
  try {
    const maybeJson: unknown = JSON.parse(rawDoc);
    if (isRecord(maybeJson)) {
      checkAudienceObject(maybeJson);
      record = maybeJson;
    } else {
      record = { id: parsed.id, text: rawDoc };
    }
  } catch {
    record = { id: parsed.id, text: rawDoc };
  }

  const fullText = extractFieldText(record, parsed.field, config.defaultField);
  if (fullText === null) notFound('Requested document field was not found.');

  // Gate 5: Verify edition and sha256 pins when supplied.
  const fieldShas = isRecord(record.field_sha256) ? record.field_sha256 : null;
  const storedSha =
    (parsed.field && fieldShas ? normalizeSha256Hex(fieldShas[parsed.field]) : undefined) ??
    normalizeSha256Hex(record.text_sha256);
  const resolvedSha =
    storedSha ??
    (parsed.pinned || config.citations ? await sha256HexOfUtf8(fullText) : undefined);
  const recordEdition =
    typeof record.edition_id === 'string'
      ? record.edition_id
      : typeof record.edition === 'string'
        ? record.edition
        : undefined;

  if (parsed.pinned) {
    if (parsed.edition !== recordEdition) {
      configChanged('Document edition changed; search again for a current citation.');
    }
    if (!resolvedSha || parsed.sha256 !== resolvedSha) {
      configChanged('Document text digest changed; search again for a current citation.');
    }
  }

  // Gate 6: Slice section/page window & verify quote bytes/segments.
  const maxSectionChars = config.maxSectionChars;
  let sourceText = fullText;
  let crumb = 'Document';
  let origin = 0;
  let startChar = 0;
  let pageNumber: number | undefined;
  let pageCount: number | undefined;
  let markStart: number | null = null;
  let markEnd: number | null = null;
  let resolvedSegments: SourceSegment[] | undefined;

  if (parsed.path === '/page') {
    if (!config.pageOffsetsKey) {
      unsupported('Physical page offsets (FSPG0001) are not configured for this catalog.');
    }
    const pageOffsets = await readFspgPageOffsets(
      options.bucket,
      config.pageOffsetsKey,
      docId,
      textMeta.numDocs,
    );
    pageCount = pageOffsets.length;
    pageNumber = parsed.page!;
    if (pageNumber < 1 || pageNumber > pageCount) notFound('Physical page not found.');
    const fullBytes = UTF8_ENCODER.encode(fullText);
    const pStart = pageOffsets[pageNumber - 1]!;
    const pEnd = pageNumber < pageCount ? pageOffsets[pageNumber]! : fullBytes.byteLength;
    if (pStart > pEnd || pEnd > fullBytes.byteLength) {
      unavailable('FSPG0001 page span exceeds document UTF-8 byte length.');
    }
    sourceText = decodeStrictUtf8(fullBytes.subarray(pStart, pEnd), 'page text');
    crumb = `Page ${pageNumber} of ${pageCount}`;

    if (parsed.at !== undefined && parsed.match !== undefined) {
      const pageBytes = UTF8_ENCODER.encode(sourceText);
      const matchBytes = UTF8_ENCODER.encode(parsed.match);
      if (!bytesEqualAt(pageBytes, parsed.at, matchBytes)) {
        configChanged('The text at the cited position changed; search again.');
      }
      const prefix = decodeStrictUtf8(pageBytes.subarray(0, parsed.at), 'quote prefix');
      const matchChar = Array.from(prefix).length;
      const pageCp = Array.from(sourceText);
      if (pageCp.length > maxSectionChars) {
        startChar = Math.max(0, matchChar - Math.floor(maxSectionChars / 2));
      }
      markStart = matchChar - startChar;
      markEnd = markStart + Array.from(parsed.match).length;
    }
  } else if (parsed.path === '/passage') {
    const fullCp = Array.from(fullText);
    const pStart = parsed.start!;
    const pEnd = parsed.end!;
    if (pStart >= fullCp.length || pEnd > fullCp.length) {
      configChanged('The cited passage range changed; search again.');
    }
    origin = pStart;
    sourceText = fullCp.slice(pStart).join('');
    crumb = 'Passage';
    const match = parsed.match!;
    if (parsed.markSegments) {
      const joined = parsed.markSegments.map(({ start, end }) => fullCp.slice(start, end).join('')).join('');
      if (joined !== match) {
        configChanged('The text at the cited passage segments changed; search again.');
      }
      resolvedSegments = parsed.markSegments;
      markStart = resolvedSegments[0]!.start - origin;
      markEnd = resolvedSegments[resolvedSegments.length - 1]!.end - origin;
    } else {
      const matchCp = Array.from(match);
      if (pStart + matchCp.length > pEnd || fullCp.slice(pStart, pStart + matchCp.length).join('') !== match) {
        configChanged('The text at the cited passage changed; search again.');
      }
      markStart = 0;
      markEnd = matchCp.length;
    }
  }

  const sourceCp = Array.from(sourceText);
  const contentCp = sourceCp.slice(startChar, startChar + maxSectionChars);
  const content = contentCp.join('');
  const truncated = startChar > 0 || sourceCp.length > startChar + contentCp.length;
  const resolvedField = parsed.field ?? config.defaultField ?? 'text';

  // Gate 7: Optional citations.fstx + citations_doc_map.u32 lookup.
  let finalSha = resolvedSha;
  let citationsList: Record<string, unknown>[] | undefined;
  if (config.citations) {
    const citRecord = await readDocCitations(bucketOrAssert(options.bucket), config.citations, docId, textMeta.numDocs);
    if (citRecord) {
      if (citRecord.text_sha256) {
        if (parsed.pinned && citRecord.text_sha256 !== parsed.sha256) {
          configChanged('Citation digest disagrees with pinned document sha256.');
        }
        if (finalSha && citRecord.text_sha256.toLowerCase() !== finalSha.toLowerCase()) {
          configChanged('Citation digest disagrees with document text_sha256.');
        }
        if (!finalSha) finalSha = citRecord.text_sha256;
      }
      const winStart = origin + startChar;
      const winEnd = winStart + contentCp.length;
      const filtered = filterCitationsForWindow(
        citRecord.citations,
        parsed.field,
        pageNumber,
        winStart,
        winEnd,
      );
      if (filtered.length > 0) citationsList = filtered;
    }
  }

  const title =
    typeof record.title === 'string' && record.title.trim()
      ? record.title
      : typeof record.name === 'string' && record.name.trim()
        ? record.name
        : parsed.id;
  const sourceUrl =
    typeof record.source_url === 'string'
      ? record.source_url
      : typeof record.url === 'string'
        ? record.url
        : null;
  const publisherUrl =
    typeof record.publisher_url === 'string'
      ? record.publisher_url
      : typeof record.listed_on === 'string'
        ? record.listed_on
        : null;

  const payload: Record<string, unknown> = {
    id: parsed.id,
    url: parsed.rawUrl,
    title,
    crumb,
    content,
    truncated,
    start_char: origin + startChar,
    source_field: resolvedField,
    ...(finalSha ? { text_sha256: finalSha } : {}),
    ...(pageNumber !== undefined ? { page: pageNumber, pages: pageCount } : {}),
    source_url: sourceUrl,
    publisher_url: publisherUrl,
    release_id: config.releaseId,
    configVersion: parsed.configVersion,
    ...(parsed.collection !== undefined ? { collection: parsed.collection } : {}),
  };

  if (markStart !== null && markEnd !== null && parsed.match !== undefined && parsed.field !== undefined) {
    const withinWindow = markStart >= 0 && markEnd > markStart && markEnd <= contentCp.length;
    const matchesInline =
      withinWindow &&
      (resolvedSegments !== undefined || contentCp.slice(markStart, markEnd).join('') === parsed.match);
    if (matchesInline) {
      const mark: Record<string, unknown> = {
        span_start: markStart,
        span_end: markEnd,
        matched_text: parsed.match,
        source_field: parsed.field,
      };
      if (parsed.pinned) {
        mark.text_sha256 = parsed.sha256;
        mark.edition_id = parsed.edition;
      }
      if (parsed.path === '/page' && pageNumber !== undefined) {
        mark.page = pageNumber;
      }
      if (parsed.path === '/passage' && resolvedSegments) {
        mark.source_segments = resolvedSegments;
      }
      payload.quote_mark = mark;
    }
  }

  if (citationsList !== undefined) {
    payload.citations = citationsList;
    payload.citation_occurrences = citationsList;
  }

  const verifiedImmutable = configVersionVerified || parsed.pinned;
  return {
    payload,
    cacheControl: verifiedImmutable ? CACHE_IMMUTABLE : CACHE_NO_STORE,
  };
}

function bucketOrAssert(bucket: PassageSectionBucket): PassageSectionBucket {
  if (!bucket || typeof bucket.get !== 'function') {
    unavailable('R2 bucket binding is missing.');
  }
  return bucket;
}
