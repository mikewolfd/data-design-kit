import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  hasPassageSectionConfig,
  readPassageSection,
  SECTION_CHARS,
} from '../../search-server/passage-section';
import { searchGraphWorker, type Bucket, type Env } from '../../search-server/serve';
import { GET as apiSectionGet, POST as apiSectionPost } from '../../src/pages/api/passages/section';
import { POST as apiPassagesPost } from '../../src/pages/api/passages';
import { isValidPassagesBody } from '../../src/lib/search-params';
import { RowSearch } from '../../src/server/row-search';
import { setTestPlatformContainer } from '../../src/server/container';
import type { CatalogSnapshot } from '../../src/domain/types';

const sha256Hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function align64(n: number): number {
  return (n + 63) & ~63;
}

function buildFstxInline(
  docs: string[],
  options: {
    docsPerFrame?: number;
    audienceScope?: string;
    corruptFrameBytes?: boolean;
  } = {},
): Uint8Array {
  const docsPerFrame = options.docsPerFrame ?? 1;
  const numDocs = docs.length;
  const numFrames = Math.ceil(numDocs / docsPerFrame);
  const compressedFrames: Uint8Array[] = [];
  const offsets: number[] = [0];
  let cursor = 0;

  for (let f = 0; f < numFrames; f++) {
    const slice = docs.slice(f * docsPerFrame, (f + 1) * docsPerFrame);
    const parts = slice.map((text) => Buffer.from(text, 'utf8'));
    const totalLen = parts.reduce((acc, buf) => acc + 4 + buf.length, 0);
    const raw = Buffer.alloc(totalLen);
    let pos = 0;
    for (const buf of parts) {
      raw.writeUInt32LE(buf.length, pos);
      pos += 4;
      buf.copy(raw, pos);
      pos += buf.length;
    }
    const deflated = options.corruptFrameBytes
      ? Buffer.from([0xff, 0xff, 0xff, 0x00])
      : deflateRawSync(raw);
    compressedFrames.push(new Uint8Array(deflated));
    cursor += deflated.length;
    offsets.push(cursor);
  }

  const makeHeader = (frameOffsetsStart: number, framesStart: number) =>
    Buffer.from(
      JSON.stringify({
        schemaVersion: '2',
        frameCodec: 'deflate-raw',
        offsetEncoding: 'u64',
        docOrder: 'identity',
        numDocs,
        docsPerFrame,
        numFrames,
        ...(options.audienceScope ? { audienceScope: options.audienceScope } : {}),
        sections: {
          frame_offsets_u64: { offset: frameOffsetsStart, nbytes: (numFrames + 1) * 8 },
          frames: { offset: framesStart, nbytes: cursor },
        },
      }),
      'utf8',
    );
  let headerBuf = makeHeader(16, 16);
  let frameOffsetsStart = align64(16 + headerBuf.length);
  let framesStart = align64(frameOffsetsStart + (numFrames + 1) * 8);
  for (let i = 0; i < 4; i++) {
    headerBuf = makeHeader(frameOffsetsStart, framesStart);
    const nextOff = align64(16 + headerBuf.length);
    const nextFrames = align64(nextOff + (numFrames + 1) * 8);
    if (nextOff === frameOffsetsStart && nextFrames === framesStart) break;
    frameOffsetsStart = nextOff;
    framesStart = nextFrames;
  }
  const out = Buffer.alloc(framesStart + cursor);
  out.write('FSTX0001', 0, 'ascii');
  out.writeBigUInt64LE(BigInt(headerBuf.length), 8);
  headerBuf.copy(out, 16);
  for (let i = 0; i < offsets.length; i++) {
    out.writeBigUInt64LE(BigInt(offsets[i]!), frameOffsetsStart + i * 8);
  }
  let writePos = framesStart;
  for (const frame of compressedFrames) {
    Buffer.from(frame).copy(out, writePos);
    writePos += frame.byteLength;
  }
  return new Uint8Array(out);
}

function buildFstxSplit(
  docs: string[],
  framesFilename: string,
  options: { docsPerFrame?: number; audienceScope?: string } = {},
): { meta: Uint8Array; frames: Uint8Array } {
  const docsPerFrame = options.docsPerFrame ?? 1;
  const numDocs = docs.length;
  const numFrames = Math.ceil(numDocs / docsPerFrame);
  const compressedFrames: Uint8Array[] = [];
  const offsets: number[] = [0];
  let cursor = 0;

  for (let f = 0; f < numFrames; f++) {
    const slice = docs.slice(f * docsPerFrame, (f + 1) * docsPerFrame);
    const parts = slice.map((text) => Buffer.from(text, 'utf8'));
    const raw = Buffer.alloc(parts.reduce((acc, b) => acc + 4 + b.length, 0));
    let pos = 0;
    for (const buf of parts) {
      raw.writeUInt32LE(buf.length, pos);
      pos += 4;
      buf.copy(raw, pos);
      pos += buf.length;
    }
    const deflated = deflateRawSync(raw);
    compressedFrames.push(new Uint8Array(deflated));
    cursor += deflated.length;
    offsets.push(cursor);
  }

  const makeHeader = (frameOffsetsStart: number) =>
    Buffer.from(
      JSON.stringify({
        schemaVersion: '2',
        frameCodec: 'deflate-raw',
        offsetEncoding: 'u64',
        docOrder: 'identity',
        numDocs,
        docsPerFrame,
        numFrames,
        framesExternal: framesFilename,
        ...(options.audienceScope ? { audienceScope: options.audienceScope } : {}),
        sections: {
          frame_offsets_u64: { offset: frameOffsetsStart, nbytes: (numFrames + 1) * 8 },
        },
      }),
      'utf8',
    );
  let headerBuf = makeHeader(16);
  let frameOffsetsStart = align64(16 + headerBuf.length);
  for (let i = 0; i < 4; i++) {
    headerBuf = makeHeader(frameOffsetsStart);
    const nextOff = align64(16 + headerBuf.length);
    if (nextOff === frameOffsetsStart) break;
    frameOffsetsStart = nextOff;
  }
  const meta = Buffer.alloc(frameOffsetsStart + (numFrames + 1) * 8);
  meta.write('FSTX0001', 0, 'ascii');
  meta.writeBigUInt64LE(BigInt(headerBuf.length), 8);
  headerBuf.copy(meta, 16);
  for (let i = 0; i < offsets.length; i++) {
    meta.writeBigUInt64LE(BigInt(offsets[i]!), frameOffsetsStart + i * 8);
  }
  const frames = Buffer.alloc(cursor);
  let pos = 0;
  for (const frame of compressedFrames) {
    Buffer.from(frame).copy(frames, pos);
    pos += frame.byteLength;
  }
  return { meta: new Uint8Array(meta), frames: new Uint8Array(frames) };
}

function buildFspg(
  perDocOffsets: number[][],
  options: { audienceScope?: string } = {},
): Uint8Array {
  const numDocs = perDocOffsets.length;
  const flatPages: number[] = [];
  const docOffsets: number[] = [0];
  for (const arr of perDocOffsets) {
    for (const v of arr) flatPages.push(v);
    docOffsets.push(flatPages.length);
  }
  const makeHeader = (offOffset: number, pgOffset: number) =>
    Buffer.from(
      JSON.stringify({
        numDocs,
        ...(options.audienceScope ? { audienceScope: options.audienceScope } : {}),
        sections: {
          offsets_u64: { offset: offOffset, nbytes: (numDocs + 1) * 8 },
          pages_i32: { offset: pgOffset, nbytes: flatPages.length * 4 },
        },
      }),
      'utf8',
    );
  let headerBuf = makeHeader(64, 128);
  let offOffset = align64(16 + headerBuf.length);
  let pgOffset = align64(offOffset + (numDocs + 1) * 8);
  for (let i = 0; i < 4; i++) {
    headerBuf = makeHeader(offOffset, pgOffset);
    const nextOff = align64(16 + headerBuf.length);
    const nextPg = align64(nextOff + (numDocs + 1) * 8);
    if (nextOff === offOffset && nextPg === pgOffset) break;
    offOffset = nextOff;
    pgOffset = nextPg;
  }
  const out = Buffer.alloc(pgOffset + flatPages.length * 4);
  out.write('FSPG0001', 0, 'ascii');
  out.writeBigUInt64LE(BigInt(headerBuf.length), 8);
  headerBuf.copy(out, 16);
  for (let i = 0; i < docOffsets.length; i++) {
    out.writeBigUInt64LE(BigInt(docOffsets[i]!), offOffset + i * 8);
  }
  for (let i = 0; i < flatPages.length; i++) {
    out.writeInt32LE(flatPages[i]!, pgOffset + i * 4);
  }
  return new Uint8Array(out);
}

function buildDocMapU32(docIds: number[]): Uint8Array {
  const buf = Buffer.alloc(docIds.length * 4);
  for (let i = 0; i < docIds.length; i++) {
    buf.writeUInt32LE(docIds[i]!, i * 4);
  }
  return new Uint8Array(buf);
}

function makeMemoryBucket(files: Record<string, Uint8Array | unknown>) {
  const gets: Array<{ key: string; range?: { offset: number; length: number } }> = [];
  const bucket: Bucket = {
    async get(key, options) {
      gets.push({ key, ...(options?.range ? { range: options.range } : {}) });
      if (!Object.prototype.hasOwnProperty.call(files, key)) return null;
      const entry = files[key];
      if (entry instanceof Uint8Array) {
        const start = options?.range ? options.range.offset : 0;
        const end = options?.range ? Math.min(entry.byteLength, start + options.range.length) : entry.byteLength;
        const slice = entry.subarray(start, end);
        return {
          size: entry.byteLength,
          json: async () => JSON.parse(new TextDecoder().decode(slice)),
          arrayBuffer: async () => slice.slice().buffer,
        };
      }
      const raw = new TextEncoder().encode(JSON.stringify(entry));
      return {
        size: raw.byteLength,
        json: async () => entry,
        arrayBuffer: async () => raw.buffer,
      };
    },
  };
  return { bucket, gets };
}

function makePassageFixture(options?: {
  pageAudience?: string;
  textAudience?: string;
  corruptText?: boolean;
}) {
  const page1 = 'Opening page with résumé café and cited phrase "Section 201(b)".';
  const longPad = 'α'.repeat(9_000);
  const longTarget = 'NEEDLE_QUOTE';
  const page2 = `${longPad}${longTarget}${'β'.repeat(9_000)}`;
  const body = `${page1}\n${page2}`;
  const page2ByteOffset = Buffer.byteLength(`${page1}\n`, 'utf8');
  const needleByteInPage2 = Buffer.byteLength(longPad, 'utf8');
  const bodySha = sha256Hex(body);
  const doc0 = JSON.stringify({
    id: 'archive-documents:000da568e3f61cab',
    title: 'Sample Congressional Hearing',
    fields: { body },
    edition_id: 'ed-2026-01',
    text_sha256: bodySha,
    source_url: 'https://source.example/hearing/1',
    listed_on: 'https://publisher.example/hearing/1',
  });
  const doc1 = JSON.stringify({
    id: 'archive-documents:1111111111111111',
    title: 'Second Document',
    fields: { body: 'Short second document body text.' },
    edition_id: 'ed-2026-02',
    text_sha256: sha256Hex('Short second document body text.'),
  });
  const doc2 = JSON.stringify({
    id: 'archive-documents:2222222222222222',
    title: 'Third Document',
    fields: { body: 'Third document tail frame content.' },
    edition_id: 'ed-2026-03',
    text_sha256: sha256Hex('Third document tail frame content.'),
  });
  const textBytes = buildFstxInline([doc0, doc1, doc2], {
    docsPerFrame: 1,
    audienceScope: options?.textAudience,
    corruptFrameBytes: options?.corruptText,
  });
  const pageOffsets = buildFspg(
    [
      [0, page2ByteOffset],
      [0],
      [0],
    ],
    { audienceScope: options?.pageAudience },
  );
  const citDoc0 = JSON.stringify({
    source_field: 'body',
    text_sha256: bodySha,
    page: 1,
    citations: [
      {
        source_field: 'body',
        text_sha256: bodySha,
        page: 1,
        span_start: 48,
        span_end: 61,
        matched_text: 'Section 201(b)',
        citation_text: 'Section 201(b)',
      },
      {
        source_field: 'body',
        text_sha256: bodySha,
        page: 2,
        span_start: 9_000,
        span_end: 9_012,
        matched_text: 'NEEDLE_QUOTE',
        citation_text: 'NEEDLE_QUOTE',
      },
    ],
  });
  const citationsSplit = buildFstxSplit([citDoc0], 'citations.frames.bin', { docsPerFrame: 1 });
  const citDocMap = buildDocMapU32([0]);
  const docIdMap = {
    'archive-documents:000da568e3f61cab': 0,
    'archive-documents:1111111111111111': 1,
    'archive-documents:2222222222222222': 2,
  };
  const releaseId = 'rel-2026-04';
  const configVersion = 'rev-abc123';
  const manifest = {
    schema_version: 'ddk-search-graph-v2',
    catalog: 'congress',
    catalogSha256: 'a'.repeat(64),
    capabilities: ['passages'],
    passages: {
      manifestKey: 'congress/passages/passage_manifest.json',
    },
    planes: {
      search: [
        {
          dataset: 'documents',
          datasetId: 'ds-docs',
          versionId: 'v1',
          key: ['id'],
          title: 'title',
          text: ['body'],
          facets: ['cited_reference'],
          index: 'c'.repeat(64),
          columns: ['id', 'title', 'body', 'cited_reference'],
          rows: 3,
          long: 0,
        },
      ],
      exactKeys: [],
    },
  };
  const passageManifest = {
    release_id: releaseId,
    configVersion,
    section: {
      textMetaKey: 'text.fstx',
      pageOffsetsKey: 'page_offsets.fspg',
      docIdMapKey: 'doc_id_map.json',
      defaultField: 'body',
      citations: {
        metaKey: 'citations.fstx',
        docMapKey: 'citations_doc_map.u32',
        docMapEntries: 1,
      },
    },
  };
  const files: Record<string, Uint8Array | unknown> = {
    'congress/current.json': manifest,
    'congress/passages/passage_manifest.json': passageManifest,
    'congress/passages/text.fstx': textBytes,
    'congress/passages/page_offsets.fspg': pageOffsets,
    'congress/passages/doc_id_map.json': docIdMap,
    'congress/passages/citations.fstx': citationsSplit.meta,
    'congress/passages/citations.frames.bin': citationsSplit.frames,
    'congress/passages/citations_doc_map.u32': citDocMap,
  };
  return {
    files,
    manifest,
    page1,
    page2,
    body,
    bodySha,
    needleByteInPage2,
    longTarget,
    releaseId,
    configVersion,
    edition: 'ed-2026-01',
  };
}

function makeSnapshot(catalogId: string, rowSearchUrl: string, sha = 'a'.repeat(64)): CatalogSnapshot {
  return {
    id: catalogId,
    title: 'Congress',
    audience: 'public',
    rowSearchUrl,
    identity: { catalogSha256: sha, lockSha256: 'b'.repeat(64) },
    fullSnapshot: async () => {
      throw new Error('unused');
    },
    catalog: {
      id: catalogId,
      datasets: [
        {
          id: 'ds-docs',
          alias: 'documents',
          versionId: 'v1',
          keyColumns: ['id'],
          disclosure: 'disclosed',
          disclosedColumns: ['id', 'title', 'body', 'cited_reference'],
          withheldColumns: [],
        },
      ],
    },
    datasets: [],
    definitions: {
      documents: {
        properties: [
          { name: 'id' },
          { name: 'title' },
          { name: 'body' },
          { name: 'cited_reference' },
        ],
      },
    },
    disclosure: {
      datasets: {
        'ds-docs': {
          mode: 'disclosed',
          columns: ['id', 'title', 'body', 'cited_reference'],
        },
      },
    },
    files: [],
    tables: [],
  } as unknown as CatalogSnapshot;
}

test('passage-section serves /page (multibyte UTF-8 + window centering + citations), /passage (markSegments), and /v1/record with immutable caching', async () => {
  const fx = makePassageFixture();
  const { bucket } = makeMemoryBucket(fx.files);
  const worker = searchGraphWorker({
    capabilities: ['passages'],
    searchPassages: async () => ({ docs: [] }),
  });
  const env: Env = { ROW_SEARCH_BUCKET: bucket };

  // 1. Unpinned /page read with multibyte UTF-8 quote_mark (must omit text_sha256/edition_id inside quote_mark!).
  const match1 = 'Section 201(b)';
  const at1 = Buffer.byteLength(fx.page1.slice(0, fx.page1.indexOf(match1)), 'utf8');
  const unpinnedUrl = `/page?id=archive-documents:000da568e3f61cab&configVersion=${fx.configVersion}&page=1&field=body&at=${at1}&match=${encodeURIComponent(match1)}`;
  const res1 = await worker.fetch(
    new Request(`https://rows.example/congress/passages/section?url=${encodeURIComponent(unpinnedUrl)}`),
    env,
    {},
  );
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('cache-control'), 'public, max-age=3600, immutable');
  const body1 = (await res1.json()) as Record<string, any>;
  assert.equal(body1.crumb, 'Page 1 of 2');
  assert.equal(body1.page, 1);
  assert.equal(body1.pages, 2);
  assert.equal(body1.release_id, fx.releaseId);
  assert.equal(body1.text_sha256, fx.bodySha);
  assert.equal(body1.source_field, 'body');
  assert.equal(
    Array.from(body1.content as string)
      .slice(body1.quote_mark.span_start, body1.quote_mark.span_end)
      .join(''),
    match1,
  );
  assert.equal(body1.quote_mark.text_sha256, undefined);
  assert.equal(body1.quote_mark.edition_id, undefined);
  assert.equal(body1.citations.length, 1);
  assert.equal(body1.citation_occurrences.length, 1);
  assert.equal(body1.citations[0].matched_text, 'Section 201(b)');

  // 2. Pinned /page read exceeding SECTION_CHARS centers around multibyte quote.
  const pinnedPage2Url = `/page?id=archive-documents:000da568e3f61cab&configVersion=${fx.configVersion}&page=2&field=body&at=${fx.needleByteInPage2}&match=${fx.longTarget}&edition=${fx.edition}&sha256=${fx.bodySha}`;
  const res2 = await worker.fetch(
    new Request('https://rows.example/congress/passages/section', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: pinnedPage2Url }),
    }),
    env,
    {},
  );
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get('cache-control'), 'public, max-age=3600, immutable');
  const body2 = (await res2.json()) as Record<string, any>;
  assert.equal(body2.truncated, true);
  assert.ok(body2.start_char > 0);
  assert.equal(Array.from(body2.content as string).length, SECTION_CHARS);
  assert.equal(
    Array.from(body2.content as string)
      .slice(body2.quote_mark.span_start, body2.quote_mark.span_end)
      .join(''),
    fx.longTarget,
  );
  assert.equal(body2.quote_mark.text_sha256, fx.bodySha);
  assert.equal(body2.quote_mark.edition_id, fx.edition);
  assert.equal(body2.citations.length, 1);
  assert.equal(body2.citations[0].matched_text, fx.longTarget);

  // 3. Pinned /passage read with markSegments.
  const start = 0;
  const end = 25;
  const segText = Array.from(fx.body).slice(0, 7).join('') + Array.from(fx.body).slice(13, 17).join('');
  const passageUrl = `/passage?id=archive-documents:000da568e3f61cab&configVersion=${fx.configVersion}&edition=${fx.edition}&sha256=${fx.bodySha}&field=body&start=${start}&end=${end}&match=${encodeURIComponent(segText)}&markSegments=0-7,13-17`;
  const res3 = await worker.fetch(
    new Request(`https://rows.example/congress/passages/section?url=${encodeURIComponent(passageUrl)}`),
    env,
    {},
  );
  assert.equal(res3.status, 200);
  const body3 = (await res3.json()) as Record<string, any>;
  assert.equal(body3.crumb, 'Passage');
  assert.deepEqual(body3.quote_mark.source_segments, [
    { start: 0, end: 7 },
    { start: 13, end: 17 },
  ]);

  // 4. /v1/record read.
  const recordUrl = `/v1/record?id=archive-documents:000da568e3f61cab&configVersion=${fx.configVersion}`;
  const res4 = await worker.fetch(
    new Request(`https://rows.example/congress/passages/section?url=${encodeURIComponent(recordUrl)}`),
    env,
    {},
  );
  assert.equal(res4.status, 200);
  const body4 = (await res4.json()) as Record<string, any>;
  assert.equal(body4.crumb, 'Document');
  assert.equal(body4.truncated, true);
  assert.equal(Array.from(body4.content as string).length, SECTION_CHARS);
});

test('passage-section supports multi-doc FSTX0001 frames (partial tail) and fails closed on 409, 403, 404, 400, 501, 503', async () => {
  // Multi-doc FSTX0001 frame (docsPerFrame=2, numDocs=3 -> partial tail frame of 1 doc).
  const multiText = buildFstxInline(['zero', 'one', 'two'], { docsPerFrame: 2 });
  const multiFspg = buildFspg([[0], [0], [0]]);
  const multiBucket = makeMemoryBucket({
    't.fstx': multiText,
    'p.fspg': multiFspg,
    'map.json': { a: 0, b: 1, c: 2 },
  });
  const tailRes = await readPassageSection({
    bucket: multiBucket.bucket,
    catalogName: 'generic',
    manifest: {
      schema_version: 'ddk-search-graph-v2',
      audienceScope: 'public',
      passages: {
        section: {
          textMetaKey: 't.fstx',
          pageOffsetsKey: 'p.fspg',
          docIdMapKey: 'map.json',
          configVersion: 'v1',
        },
      },
    },
    rawUrl: '/page?id=c&configVersion=v1&page=1&field=text',
  });
  assert.equal(tailRes.payload.content, 'two');
  assert.equal(tailRes.cacheControl, 'public, max-age=3600, immutable');

  const fx = makePassageFixture();
  const { bucket, gets } = makeMemoryBucket(fx.files);
  const worker = searchGraphWorker({ capabilities: ['passages'] });
  const env: Env = { ROW_SEARCH_BUCKET: bucket };

  // 409 configuration_changed on configVersion drift.
  const driftUrl = `/v1/record?id=archive-documents:000da568e3f61cab&configVersion=stale-rev`;
  const driftRes = await worker.fetch(
    new Request(`https://rows.example/congress/passages/section?url=${encodeURIComponent(driftUrl)}`),
    env,
    {},
  );
  assert.equal(driftRes.status, 409);
  assert.equal(driftRes.headers.get('cache-control'), 'no-store');
  assert.equal(((await driftRes.json()) as { code?: string }).code, 'configuration_changed');

  // 409 configuration_changed on mutated quote bytes.
  const badQuoteUrl = `/page?id=archive-documents:000da568e3f61cab&configVersion=${fx.configVersion}&page=1&field=body&at=0&match=WRONG`;
  const badQuoteRes = await worker.fetch(
    new Request(`https://rows.example/congress/passages/section?url=${encodeURIComponent(badQuoteUrl)}`),
    env,
    {},
  );
  assert.equal(badQuoteRes.status, 409);
  assert.equal(((await badQuoteRes.json()) as { code?: string }).code, 'configuration_changed');

  // 403 disclosure_refused strictly BEFORE any R2 I/O.
  const beforeGets = gets.length;
  const scopedUrl = `/page?id=x&configVersion=${fx.configVersion}&page=1&field=body&audienceScope=enclave_private`;
  const r403a = await worker.fetch(
    new Request(`https://rows.example/congress/passages/section?url=${encodeURIComponent(scopedUrl)}`),
    env,
    {},
  );
  assert.equal(r403a.status, 403);
  assert.equal(gets.length, beforeGets);

  const r403b = await worker.fetch(
    new Request(
      `https://rows.example/congress/passages/section?url=${encodeURIComponent(`/v1/record?id=x&configVersion=${fx.configVersion}`)}`,
      { headers: { 'x-audience-scope': 'enclave_private' } },
    ),
    env,
    {},
  );
  assert.equal(r403b.status, 403);
  assert.equal(gets.length, beforeGets);

  const r403c = await worker.fetch(
    new Request(
      `https://rows.example/congress/passages/section?url=${encodeURIComponent(`/v1/record?id=x&configVersion=${fx.configVersion}`)}`,
    ),
    { ROW_SEARCH_BUCKET: bucket, AUDIENCE_SCOPE: 'enclave_private' },
    {},
  );
  assert.equal(r403c.status, 403);
  assert.equal(gets.length, beforeGets);

  const r403d = await worker.fetch(
    new Request(
      `https://rows.example/congress/passages/section?url=${encodeURIComponent(`/v1/record?id=x&configVersion=${fx.configVersion}&visibility_rank=1`)}`,
    ),
    env,
    {},
  );
  assert.equal(r403d.status, 403);
  assert.equal(gets.length, beforeGets);

  // Non-public FSPG0001 header refused with 403.
  const privatePg = makePassageFixture({ pageAudience: 'enclave_private' });
  const privPgRes = await worker.fetch(
    new Request(
      `https://rows.example/congress/passages/section?url=${encodeURIComponent(`/page?id=archive-documents:000da568e3f61cab&configVersion=${fx.configVersion}&page=1&field=body`)}`,
    ),
    { ROW_SEARCH_BUCKET: makeMemoryBucket(privatePg.files).bucket },
    {},
  );
  assert.equal(privPgRes.status, 403);

  // 404 missing doc & out-of-range page.
  const missDoc = await worker.fetch(
    new Request(
      `https://rows.example/congress/passages/section?url=${encodeURIComponent(`/v1/record?id=nope&configVersion=${fx.configVersion}`)}`,
    ),
    env,
    {},
  );
  assert.equal(missDoc.status, 404);
  const missPage = await worker.fetch(
    new Request(
      `https://rows.example/congress/passages/section?url=${encodeURIComponent(`/page?id=archive-documents:000da568e3f61cab&configVersion=${fx.configVersion}&page=9&field=body`)}`,
    ),
    env,
    {},
  );
  assert.equal(missPage.status, 404);

  // 400 invalid_section_url planted controls.
  for (const bad of [
    'https://evil.example/page?id=x&configVersion=v1&page=1&field=body',
    '/page/../secret?id=x&configVersion=v1&page=1&field=body',
    '/page?id=x&configVersion=v1&page=1&field=body&at=0',
    '/page?id=x&configVersion=v1&page=abc&field=body',
    '/page?id=x&id=y&configVersion=v1&page=1&field=body',
    '/passage?id=x&configVersion=v1&field=body&start=0&end=5&match=hello',
  ]) {
    const r = await worker.fetch(
      new Request(`https://rows.example/congress/passages/section?url=${encodeURIComponent(bad)}`),
      env,
      {},
    );
    assert.equal(r.status, 400, bad);
    assert.equal(((await r.json()) as { code?: string }).code, 'invalid_section_url');
  }

  // 501 when legacy passage_manifest.json has no section text block.
  const legacyBucket = makeMemoryBucket({
    'congress/current.json': fx.manifest,
    'congress/passages/passage_manifest.json': { numDocs: 1, numPassages: 1 },
  });
  const legacyRes = await worker.fetch(
    new Request(
      `https://rows.example/congress/passages/section?url=${encodeURIComponent(`/v1/record?id=x&configVersion=v1`)}`,
    ),
    { ROW_SEARCH_BUCKET: legacyBucket.bucket },
    {},
  );
  assert.equal(legacyRes.status, 501);

  // 503 on corrupt deflate-raw frame.
  const corruptFx = makePassageFixture({ corruptText: true });
  const corruptRes = await worker.fetch(
    new Request(
      `https://rows.example/congress/passages/section?url=${encodeURIComponent(`/v1/record?id=archive-documents:000da568e3f61cab&configVersion=${fx.configVersion}`)}`,
    ),
    { ROW_SEARCH_BUCKET: makeMemoryBucket(corruptFx.files).bucket },
    {},
  );
  assert.equal(corruptRes.status, 503);
});

test('/api/passages/section and /api/passages support fulltext + cited_reference filters and enforce 403/409/Cache-Control', async () => {
  const fx = makePassageFixture();
  const { bucket } = makeMemoryBucket(fx.files);
  const worker = searchGraphWorker({
    capabilities: ['passages'],
    searchPassages: async (_b, _m, req) => ({
      docs: [{ docId: 0, score: 1, citations: null }],
      passages: [],
      echoMode: req.mode,
      echoFilters: req.filters,
    }),
  });
  const env: Env = { ROW_SEARCH_BUCKET: bucket };
  let upstreamCalls = 0;
  const rowSearch = new RowSearch({} as any, {
    fetch: async (input, init) => {
      upstreamCalls += 1;
      const req = input instanceof Request ? input : new Request(String(input), init);
      return worker.fetch(req, env, {});
    },
  });

  // isValidPassagesBody accepts mode + cited_reference / fulltext bm25Passages (including empty query) and rejects invalid variants.
  assert.equal(
    isValidPassagesBody({ query: '', mode: 'fulltext', filters: { cited_reference: ['usc:42:1983'] } }),
    true,
  );
  assert.equal(
    isValidPassagesBody({ query: '', mode: 'fulltext', bm25Passages: [{ passageId: 1, score: 2.5 }] }),
    true,
  );
  assert.equal(
    isValidPassagesBody({ query: 'rights', mode: 'fulltext', queryVector: [1, 0] }),
    false,
  );
  assert.equal(
    isValidPassagesBody({ query: 'rights', filters: { cited_reference: ['usc:42\n1983'] } }),
    false,
  );
  assert.equal(isValidPassagesBody({ query: 'rights', mode: 'hybrid' }), true);
  assert.equal(isValidPassagesBody({ query: 'rights', mode: 'semantic' }), false);
  assert.equal(isValidPassagesBody({ query: '', mode: 'fulltext' }), false);

  const snapshot = makeSnapshot('congress', 'https://rows.example/congress');
  const prev = undefined;
  setTestPlatformContainer({
    catalogService: { snapshot: async () => snapshot },
    rowSearch,
    searchEngine: rowSearch,
  } as any);
  try {
    // GET /api/passages/section forwards Cache-Control: public, max-age=3600, immutable.
    const secUrl = `/v1/record?id=archive-documents:000da568e3f61cab&configVersion=${fx.configVersion}`;
    const gRes = await apiSectionGet({
      request: new Request(
        `https://viewer.example/api/passages/section?catalogId=congress&url=${encodeURIComponent(secUrl)}`,
      ),
      locals: {},
    } as any);
    assert.equal(gRes.status, 200);
    assert.equal(gRes.headers.get('cache-control'), 'public, max-age=3600, immutable');
    assert.equal(((await gRes.json()) as { id?: string }).id, 'archive-documents:000da568e3f61cab');

    // POST /api/passages/section propagates 409 configuration_changed.
    const pDrift = await apiSectionPost({
      request: new Request('https://viewer.example/api/passages/section', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          catalogId: 'congress',
          url: '/v1/record?id=archive-documents:000da568e3f61cab&configVersion=wrong',
        }),
      }),
      locals: {},
    } as any);
    assert.equal(pDrift.status, 409);
    assert.equal(((await pDrift.json()) as { error?: { code?: string } }).error?.code, 'configuration_changed');

    // 403 disclosure_refused strictly before upstream fetch.
    const callsBefore = upstreamCalls;
    const p403 = await apiSectionGet({
      request: new Request(
        `https://viewer.example/api/passages/section?catalogId=congress&url=${encodeURIComponent('/v1/record?id=x&configVersion=v1&audienceScope=enclave_private')}`,
      ),
      locals: {},
    } as any);
    assert.equal(p403.status, 403);
    assert.equal(upstreamCalls, callsBefore);

    // POST /api/passages accepts mode='fulltext' + cited_reference with empty query.
    const passRes = await apiPassagesPost({
      request: new Request('https://viewer.example/api/passages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          catalogId: 'congress',
          query: '',
          mode: 'fulltext',
          filters: { cited_reference: ['usc:42:1983'] },
        }),
      }),
      locals: {},
    } as any);
    assert.equal(passRes.status, 200, await passRes.clone().text());
    const passBody = (await passRes.json()) as Record<string, any>;
    assert.equal(passBody.echoMode, 'fulltext');
    assert.deepEqual(passBody.echoFilters, { cited_reference: ['usc:42:1983'] });

    // POST /api/passages still fails closed on visibility_rank != 0.
    const vis403 = await apiPassagesPost({
      request: new Request('https://viewer.example/api/passages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          catalogId: 'congress',
          query: '',
          mode: 'fulltext',
          filters: { cited_reference: ['usc:42:1983'], visibility_rank: ['1'] },
        }),
      }),
      locals: {},
    } as any);
    assert.equal(vis403.status, 403);

    // RowSearch.passageSection refuses non-public snapshot/audience before upstream fetch.
    const prevCalls = upstreamCalls;
    await assert.rejects(
      () =>
        rowSearch.passageSection(
          { catalogId: 'congress', url: secUrl },
          { snapshot: { ...snapshot, audience: 'local' as any }, audience: 'public' },
        ),
      (err: any) => err?.status === 403 && err?.code === 'disclosure_refused',
    );
    await assert.rejects(
      () =>
        rowSearch.passageSection(
          { catalogId: 'congress', url: secUrl },
          { snapshot, audience: 'local' as any },
        ),
      (err: any) => err?.status === 403 && err?.code === 'disclosure_refused',
    );
    assert.equal(upstreamCalls, prevCalls);

    // GET /api/passages/section checks disclosure across ALL duplicate url params before returning 400.
    const dup403 = await apiSectionGet({
      request: new Request(
        `https://viewer.example/api/passages/section?catalogId=congress&url=${encodeURIComponent(secUrl)}&url=${encodeURIComponent('/v1/record?id=x&configVersion=v1&audienceScope=enclave_private')}`,
      ),
      locals: {},
    } as any);
    assert.equal(dup403.status, 403);
    assert.equal(upstreamCalls, prevCalls);

    // Routing snapshot with withheld column refuses /api/passages/section on withheld field and whole-record read.
    const partialSnap = {
      ...snapshot,
      catalog: {
        id: 'congress',
        datasets: [
          {
            id: 'ds-docs',
            alias: 'documents',
            versionId: 'v1',
            keyColumns: ['id'],
            disclosure: 'partial',
            disclosedColumns: ['id', 'title'],
            withheldColumns: ['body'],
          },
        ],
      },
    } as unknown as CatalogSnapshot;
    setTestPlatformContainer({
      catalogService: { snapshot: async () => partialSnap },
      rowSearch,
      searchEngine: rowSearch,
    } as any);
    const withheldFieldRes = await apiSectionGet({
      request: new Request(
        `https://viewer.example/api/passages/section?catalogId=congress&url=${encodeURIComponent(`/page?id=x&configVersion=${fx.configVersion}&page=1&field=body`)}`,
      ),
      locals: {},
    } as any);
    assert.equal(withheldFieldRes.status, 403);
    const withheldRecRes = await apiSectionGet({
      request: new Request(
        `https://viewer.example/api/passages/section?catalogId=congress&url=${encodeURIComponent(secUrl)}`,
      ),
      locals: {},
    } as any);
    assert.equal(withheldRecRes.status, 403);
    assert.equal(upstreamCalls, prevCalls);
  } finally {
    setTestPlatformContainer(prev);
  }
});

test('review regressions: resolveExactKey contract, markSegments bounds, unpinned citation SHA 409, and sectionReady gating', async () => {
  // 1. hasPassageSectionConfig requires resolver for inline configs and honors sectionReady: true for manifestKey.
  assert.equal(hasPassageSectionConfig({ manifestKey: 'p/passage_manifest.json' }), false);
  assert.equal(
    hasPassageSectionConfig({ manifestKey: 'p/passage_manifest.json', sectionReady: true }),
    true,
  );
  assert.equal(hasPassageSectionConfig({ section: { textMetaKey: 't.fstx' } }), false);
  assert.equal(
    hasPassageSectionConfig({ section: { textMetaKey: 't.fstx', docIdMapKey: 'map.json' } }),
    true,
  );

  // 2. resolveExactKey contract via serve.ts (forSearch: true, declared dataset/index/encoding, explicit docIdField, 403/404/DdkWireError).
  const fx = makePassageFixture();
  const baseFiles = { ...fx.files };
  const exactManifest = {
    ...fx.manifest,
    passages: {
      section: {
        textMetaKey: 'congress/passages/text.fstx',
        pageOffsetsKey: 'congress/passages/page_offsets.fspg',
        exactKeysDataset: 'doc_keys',
        exactKeysIndexName: 'by_ext_id',
        docIdField: 'internal_doc_id',
        defaultField: 'body',
        configVersion: fx.configVersion,
      },
    },
    planes: {
      search: [],
      exactKeys: [
        {
          dataset: 'doc_keys',
          datasetId: 'ds-doc-keys',
          versionId: 'v1',
          key: ['ext_id'],
          lookupIndexes: [
            {
              name: 'by_ext_id',
              fields: ['ext_id'],
              keyEncoding: 'colon',
              cardinality: 'one-to-one',
            },
          ],
          index: 'd'.repeat(64),
          rows: 3,
        },
      ],
    },
  };
  baseFiles['congress/current.json'] = exactManifest;
  const { bucket } = makeMemoryBucket(baseFiles);
  let resolveMode: 'ok' | 'missing' | 'private' | 'throw403' | 'throw504' = 'ok';
  let seenReq: Record<string, unknown> | undefined;
  let seenForSearch: boolean | undefined;
  const exactWorker = searchGraphWorker({
    capabilities: ['exact_resolve'],
    resolve: async (_b, _m, req, ctx) => {
      seenReq = req;
      seenForSearch = ctx.forSearch;
      if (resolveMode === 'missing') return { matches: [] };
      if (resolveMode === 'private') {
        return {
          matches: [
            {
              primaryKey: 'archive-documents:000da568e3f61cab',
              payload: { internal_doc_id: 0 },
              audienceScope: 'enclave_private',
            },
          ],
        };
      }
      if (resolveMode === 'throw403') {
        throw Object.assign(new Error('denied'), { status: 403, code: 'enclave_private' });
      }
      if (resolveMode === 'throw504') {
        throw Object.assign(new Error('budget'), { status: 504, code: 'subrequest_budget' });
      }
      return {
        matches: [
          {
            primaryKey: 'archive-documents:000da568e3f61cab',
            payload: { internal_doc_id: 0 },
          },
        ],
      };
    },
  });
  const env: Env = { ROW_SEARCH_BUCKET: bucket };
  const exactCaps = (await (
    await exactWorker.fetch(new Request('https://rows.example/congress/capabilities'), env, {})
  ).json()) as { capabilities: string[] };
  assert.ok(exactCaps.capabilities.includes('passages_section'));

  const recUrl = `/v1/record?id=archive-documents:000da568e3f61cab&configVersion=${fx.configVersion}`;
  const okRes = await exactWorker.fetch(
    new Request(`https://rows.example/congress/passages/section?url=${encodeURIComponent(recUrl)}`),
    env,
    {},
  );
  assert.equal(okRes.status, 200);
  assert.equal(seenForSearch, true);
  assert.equal(seenReq?.dataset, 'doc_keys');
  assert.equal(seenReq?.indexName, 'by_ext_id');
  assert.equal(seenReq?.keyEncoding, 'colon');

  resolveMode = 'missing';
  assert.equal(
    (
      await exactWorker.fetch(
        new Request(`https://rows.example/congress/passages/section?url=${encodeURIComponent(recUrl)}`),
        env,
        {},
      )
    ).status,
    404,
  );
  resolveMode = 'private';
  assert.equal(
    (
      await exactWorker.fetch(
        new Request(`https://rows.example/congress/passages/section?url=${encodeURIComponent(recUrl)}`),
        env,
        {},
      )
    ).status,
    403,
  );
  resolveMode = 'throw403';
  assert.equal(
    (
      await exactWorker.fetch(
        new Request(`https://rows.example/congress/passages/section?url=${encodeURIComponent(recUrl)}`),
        env,
        {},
      )
    ).status,
    403,
  );
  resolveMode = 'throw504';
  assert.equal(
    (
      await exactWorker.fetch(
        new Request(`https://rows.example/congress/passages/section?url=${encodeURIComponent(recUrl)}`),
        env,
        {},
      )
    ).status,
    504,
  );

  // Duplicate url disclosure check in serve.ts runs before 400.
  const serveDup403 = await exactWorker.fetch(
    new Request(
      `https://rows.example/congress/passages/section?url=${encodeURIComponent(recUrl)}&url=${encodeURIComponent('/v1/record?id=x&configVersion=v1&audienceScope=enclave_private')}`,
    ),
    env,
    {},
  );
  assert.equal(serveDup403.status, 403);

  // 3. markSegments non-zero start, truncated window omits quote_mark, and match overflow past end returns 409.
  const fx2 = makePassageFixture();
  const { bucket: b2 } = makeMemoryBucket(fx2.files);
  const segStart = 5;
  const segText = Array.from(fx2.body).slice(5, 10).join('') + Array.from(fx2.body).slice(13, 17).join('');
  const segRes = await readPassageSection({
    bucket: b2,
    catalogName: 'congress',
    manifest: fx2.manifest,
    rawUrl: `/passage?id=archive-documents:000da568e3f61cab&configVersion=${fx2.configVersion}&edition=${fx2.edition}&sha256=${fx2.bodySha}&field=body&start=0&end=25&match=${encodeURIComponent(segText)}&markSegments=${segStart}-10,13-17`,
  });
  const mark = segRes.payload.quote_mark as Record<string, any>;
  assert.equal(mark.span_start, segStart);
  assert.equal(mark.span_end, 17);

  // Passage whose end exceeds maxSectionChars (16000) omits quote_mark safely.
  const tailSegText = Array.from(fx2.body).slice(16_010, 16_020).join('');
  const truncSegRes = await readPassageSection({
    bucket: b2,
    catalogName: 'congress',
    manifest: fx2.manifest,
    rawUrl: `/passage?id=archive-documents:000da568e3f61cab&configVersion=${fx2.configVersion}&edition=${fx2.edition}&sha256=${fx2.bodySha}&field=body&start=0&end=16025&match=${encodeURIComponent(tailSegText)}&markSegments=16010-16020`,
  });
  assert.equal(truncSegRes.payload.quote_mark, undefined);

  // Non-segmented /passage where match overflows end throws 409.
  await assert.rejects(
    () =>
      readPassageSection({
        bucket: b2,
        catalogName: 'congress',
        manifest: fx2.manifest,
        rawUrl: `/passage?id=archive-documents:000da568e3f61cab&configVersion=${fx2.configVersion}&edition=${fx2.edition}&sha256=${fx2.bodySha}&field=body&start=0&end=3&match=Opening`,
      }),
    (err: any) => err?.status === 409 && err?.code === 'configuration_changed',
  );

  // 4. Unpinned read with mismatched citations.fstx text_sha256 fails closed 409.
  const mismatchFx = makePassageFixture();
  const badCitDoc = JSON.stringify({
    source_field: 'body',
    text_sha256: 'f'.repeat(64),
    page: 1,
    citations: [],
  });
  const badCitSplit = buildFstxSplit([badCitDoc], 'citations.frames.bin', { docsPerFrame: 1 });
  mismatchFx.files['congress/passages/citations.fstx'] = badCitSplit.meta;
  mismatchFx.files['congress/passages/citations.frames.bin'] = badCitSplit.frames;
  await assert.rejects(
    () =>
      readPassageSection({
        bucket: makeMemoryBucket(mismatchFx.files).bucket,
        catalogName: 'congress',
        manifest: mismatchFx.manifest,
        rawUrl: `/v1/record?id=archive-documents:000da568e3f61cab&configVersion=${mismatchFx.configVersion}`,
      }),
    (err: any) => err?.status === 409 && err?.code === 'configuration_changed',
  );
});

test('RowSearch.passages preserves CitationsReader projection + nested citations while stripping unsafe URLs and private entries', async () => {
  const sha = 'a'.repeat(64);
  const workerPayload = {
    docs: [
      {
        docId: 42,
        score: 0.88,
        bestPassageId: 901,
        passages: 2,
        page: 105,
        pageAt: 2455,
        charStart: 100,
        charEnd: 350,
        fieldId: 0,
        citations: {
          source_field: 'body',
          text_sha256: sha,
          page: null,
          citations: {
            member_key: 'ec3f950b2fe10492',
            title: 'HOUSING AFFORDABILITY HEARING',
            source_url: 'https://www.govinfo.gov/content/pkg/CHRG-114hhrg24066.zip',
            publisher_url: 'javascript:alert(1)',
            congress: 114,
            document_date: '2016-05-12',
            committee_keys: ['hsba00', 'hsba04'],
            identifiers: ['CHRG-114hhrg24066'],
          },
        },
      },
      {
        docId: 43,
        score: 0.77,
        bestPassageId: 902,
        passages: 1,
        page: 7,
        citations: {
          source_field: 'body',
          text_sha256: sha,
          page: 7,
          citations: [
            {
              span_start: 10,
              span_end: 25,
              matched_text: '26 U.S.C. 32(a)',
              cited_reference: 'usc:26:32(a)',
              url: '/page?id=doc-43&page=7&configVersion=v1',
              source_segments: [
                { start: 10, end: 25 },
                { start: 30, end: 20 },
              ],
            },
            {
              span_start: 40,
              span_end: 50,
              matched_text: 'unsafe link',
              url: 'javascript:alert(2)',
            },
            {
              span_start: 60,
              span_end: 70,
              matched_text: 'private leaked',
              visibility_rank: 1,
            },
          ],
        },
      },
    ],
    passages: [],
    telemetry: { costUsd: 0 },
  };
  const fetcher: typeof fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/capabilities')) {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'congress',
        catalogSha256: sha,
        capabilities: ['sparse', 'passages'],
        tables: {
          search: [
            {
              dataset: 'documents',
              datasetId: 'ds-docs',
              versionId: 'v1',
              key: ['id'],
              live: false,
              columns: ['id', 'title', 'body'],
              passages: 'congress/passages/passage_manifest.json',
            },
          ],
        },
      });
    }
    return Response.json(workerPayload);
  };
  const rowSearch = new RowSearch({} as any, { fetch: fetcher });
  const snapshot = makeSnapshot('congress', 'https://rows.example/congress');
  const res = (await rowSearch.passages(
    { query: 'housing', mode: 'hybrid', limit: 2 },
    { snapshot },
  )) as { docs: Array<Record<string, any>> };

  assert.equal(res.docs.length, 2);
  const d0 = res.docs[0]!;
  assert.equal(d0.pageNumber, 105);
  assert.equal(
    d0.pageAnchorUrl,
    'https://www.govinfo.gov/content/pkg/CHRG-114hhrg24066.zip#page=105',
  );
  assert.equal(d0.citations.source_field, 'body');
  assert.equal(d0.citations.text_sha256, sha);
  assert.equal(d0.citations.page, null);
  assert.equal(d0.citations.title, 'HOUSING AFFORDABILITY HEARING');
  assert.equal(
    d0.citations.sourceUrl,
    'https://www.govinfo.gov/content/pkg/CHRG-114hhrg24066.zip',
  );
  assert.equal(d0.citations.citations.member_key, 'ec3f950b2fe10492');
  assert.equal(d0.citations.citations.congress, 114);
  assert.deepEqual(d0.citations.citations.committee_keys, ['hsba00', 'hsba04']);
  assert.equal(d0.citations.citations.publisher_url, undefined);

  const d1 = res.docs[1]!;
  assert.equal(d1.pageNumber, 7);
  assert.equal(d1.citations.page, 7);
  assert.equal(d1.citations.citations.length, 2);
  assert.equal(d1.citations.citations[0].url, '/page?id=doc-43&page=7&configVersion=v1');
  assert.deepEqual(d1.citations.citations[0].source_segments, [{ start: 10, end: 25 }]);
  assert.equal(d1.citations.citations[1].url, undefined);

  // Security & edge-case regressions (Findings 1-8):
  // - 35th-key visibility_rank: 1, wrapper visibility_rank: 1, doc-level visibility_rank: 1,
  //   nested source_segments visibility_rank: 1, -0, case-insensitive URL schemes (listed_on/href/link/URL),
  //   relative source_url fallback to absolute sourceUrl, __proto__ skipping, non-mutation, and 403 audienceScope.
  const trailing35: Record<string, unknown> = {};
  for (let i = 0; i < 34; i += 1) trailing35[`k${i}`] = `v${i}`;
  trailing35.visibility_rank = 1;
  const protoEntry = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","label":"safe","listed_on":"javascript:alert(1)","href":"data:text/html,x","link":"vbscript:msg","URL":"//evil.example/x","Source_Url":"/page?id=1\\\\bad","pageAnchorUrl":"/page?id=1&audienceScope=enclave_private"}',
  );
  const sparseArr = new Array(3);
  sparseArr[1] = 'kept';
  const longTitle = 'A'.repeat(350);
  const secPayload = {
    docs: [
      {
        docId: 50,
        score: 0.9,
        visibility_rank: 1,
        citations: { source_field: 'body', text_sha256: sha, page: 1, citations: { title: 'Hidden Doc' } },
      },
      {
        docId: 51,
        score: 0.85,
        page: 3,
        citations: {
          visibility_rank: 1,
          source_field: 'body',
          title: 'Secret Wrapper',
          sourceUrl: 'https://example.org/secret.pdf',
          citations: [{ matched_text: 'should be wiped' }],
        },
      },
      {
        docId: 52,
        score: 0.8,
        page: 4,
        citations: {
          source_field: null,
          text_sha256: null,
          page: null,
          citations: [
            trailing35,
            { matched_text: 'neg-zero', visibility_rank: -0 },
            { matched_text: 'nested-rank', meta: { visibility_rank: '1' } },
            { matched_text: 'seg-rank', source_segments: [{ start: 0, end: 5, visibility_rank: 1 }] },
            protoEntry,
          ],
        },
      },
      {
        docId: 53,
        score: 0.75,
        page: 8,
        citations: {
          source_field: 'body',
          text_sha256: sha,
          citations: {
            title: longTitle,
            source_url: '/page?id=53&page=8&configVersion=v1',
            sourceUrl: 'https://example.org/fallback.pdf',
            tags: sparseArr,
            empty_list: [],
            dropped_objs: [{ a: 1 }, { b: 2 }],
          },
        },
      },
    ],
    passages: [],
    telemetry: { costUsd: 0 },
  };
  const secSnapshotCopy = JSON.stringify(secPayload);
  const secFetcher: typeof fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/capabilities')) {
      return Response.json({
        schema_version: 'ddk-search-graph-v2',
        catalog: 'congress',
        catalogSha256: sha,
        capabilities: ['sparse', 'passages'],
        tables: {
          search: [
            {
              dataset: 'documents',
              datasetId: 'ds-docs',
              versionId: 'v1',
              key: ['id'],
              live: false,
              columns: ['id', 'title', 'body'],
              passages: 'congress/passages/passage_manifest.json',
            },
          ],
        },
      });
    }
    // Send literal -0 on the wire (Response.json/JSON.stringify coerces JS -0 to "0").
    const rawJson = JSON.stringify(secPayload).replace(
      '"matched_text":"neg-zero","visibility_rank":0',
      '"matched_text":"neg-zero","visibility_rank":-0',
    );
    return new Response(rawJson, { headers: { 'content-type': 'application/json' } });
  };
  const secSearch = new RowSearch({} as any, { fetch: secFetcher });
  const secRes = (await secSearch.passages(
    { query: 'security', mode: 'hybrid', limit: 5 },
    { snapshot },
  )) as { docs: Array<Record<string, any>> };

  // Doc 50 (doc-level visibility_rank: 1) dropped completely.
  assert.deepEqual(
    secRes.docs.map((d) => d.docId),
    [51, 52, 53],
  );
  // Doc 51 (wrapper visibility_rank: 1) has citations and pageAnchorUrl stripped.
  assert.equal(secRes.docs[0]!.citations, undefined);
  assert.equal(secRes.docs[0]!.pageAnchorUrl, undefined);
  // Doc 52 drops trailing35, -0, nested-rank, and seg-rank; keeps only sanitized protoEntry.
  const d52 = secRes.docs[1]!;
  assert.equal(d52.citations.source_field, null);
  assert.equal(d52.citations.text_sha256, null);
  assert.equal(d52.citations.page, null);
  assert.equal(d52.citations.citations.length, 1);
  assert.deepEqual(d52.citations.citations[0], { label: 'safe' });
  // Doc 53 falls back from relative source_url to absolute sourceUrl, lifts 300-char title, handles sparse/empty/dropped arrays.
  const d53 = secRes.docs[2]!;
  assert.equal(d53.citations.sourceUrl, 'https://example.org/fallback.pdf');
  assert.equal(d53.pageAnchorUrl, 'https://example.org/fallback.pdf#page=8');
  assert.equal(d53.citations.title, 'A'.repeat(300));
  assert.deepEqual(d53.citations.citations.tags, ['kept']);
  assert.deepEqual(d53.citations.citations.empty_list, []);
  assert.equal(d53.citations.citations.dropped_objs, undefined);
  // Input payload was not mutated.
  assert.equal(JSON.stringify(secPayload), secSnapshotCopy);

  // Private audienceScope on worker passage payload fails closed 403.
  const privSearch = new RowSearch({} as any, {
    fetch: async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('/capabilities')) return secFetcher(input);
      return Response.json({
        docs: [{ docId: 1, score: 1, citations: { audienceScope: 'enclave_private' } }],
        passages: [],
      });
    },
  });
  await assert.rejects(
    () => privSearch.passages({ query: 'private', mode: 'hybrid' }, { snapshot }),
    (err: any) => err?.status === 403 && err?.code === 'disclosure_refused',
  );
});
