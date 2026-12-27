/**
 * Integration tests for `viewer/search-server/engine-factory.mjs` + `searchGraphWorker`
 * covering real `vpack-wasm` instantiation (worker-full), sparse search, FSEK0002 exact-key
 * resolution, CSR 1..6 hop BiBFS traversal, > 6 rejection, and fail-closed FSGX0001
 * `enclave_private` handling.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import ts from 'typescript';
import { createDdkEngine } from '../../search-server/engine-factory.mjs';
import { limits, type SearchGraphManifestV2 } from '../../search-server/rows';
import { searchGraphWorker, type Bucket } from '../../search-server/serve';
import * as wasm from '../../search-server/vendor/cloudflare-worker/vpack-wasm-pkg/vpack_wasm.js';
import { crc32c } from '../../search-server/vendor/vpack-webgpu/container.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const WASM_PATH = resolve(
  HERE,
  '../../search-server/vendor/cloudflare-worker/vpack-wasm-pkg/vpack_wasm_bg.wasm',
);
const WASM_BYTES = readFileSync(WASM_PATH);
wasm.initSync({ module: new WebAssembly.Module(WASM_BYTES) });

const CATALOG = 'urn:example:ddk-engine:catalog:public';
const CATALOG_SHA = 'a'.repeat(64);
const SHA256_RE = /^[a-f0-9]{64}$/;
const OPEN_ENDED_YEAR = 65535;
const ATTR_CURRENT = 1n << 12n;
const ATTR_ASSERTED = 1n << 13n;
const ATTR_INVERSE = 1n << 15n;

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeMockR2Bucket(entries: Map<string, Uint8Array>): Bucket {
  return {
    async get(key: string, options?: { range?: { offset: number; length: number } }) {
      const full = entries.get(key);
      if (!full) return null;
      const etag = `"${sha256Hex(full).slice(0, 16)}"`;
      if (options?.range) {
        const start = options.range.offset;
        const end = Math.min(full.byteLength, start + options.range.length);
        const slice = full.slice(start, end);
        return {
          size: full.byteLength,
          etag,
          httpEtag: etag,
          json: async () => JSON.parse(new TextDecoder().decode(slice)),
          arrayBuffer: async () =>
            slice.buffer.slice(
              slice.byteOffset,
              slice.byteOffset + slice.byteLength,
            ) as ArrayBuffer,
        };
      }
      return {
        size: full.byteLength,
        etag,
        httpEtag: etag,
        json: async () => JSON.parse(new TextDecoder().decode(full)),
        arrayBuffer: async () =>
          full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength) as ArrayBuffer,
      };
    },
  };
}

/** Build a valid FSTX0001 v2 deflate-raw text store (single frame). */
function buildFstx(docs: string[]): { meta: Uint8Array; frames: Uint8Array } {
  const parts = docs.map((text) => {
    const raw = Buffer.from(text, 'utf8');
    const len = Buffer.allocUnsafe(4);
    len.writeUInt32LE(raw.byteLength, 0);
    return Buffer.concat([len, raw]);
  });
  const payload = Buffer.concat(parts);
  const comp = deflateRawSync(payload);
  const frames = new Uint8Array(comp.buffer, comp.byteOffset, comp.byteLength).slice();

  const offsetsBuf = Buffer.allocUnsafe(16);
  offsetsBuf.writeBigUInt64LE(0n, 0);
  offsetsBuf.writeBigUInt64LE(BigInt(frames.byteLength), 8);

  const headerObj = {
    schemaVersion: '2',
    frameCodec: 'deflate-raw',
    offsetEncoding: 'u64',
    framesExternal: 'text.frames.bin',
    externalFramesBytes: frames.byteLength,
    docsPerFrame: Math.max(1, docs.length),
    numDocs: docs.length,
    numFrames: 1,
    sections: {
      frame_offsets_u64: { offset: 0, nbytes: offsetsBuf.byteLength },
    },
  };
  let hdrBytes = Buffer.from(JSON.stringify(headerObj), 'utf8');
  let headerEnd = 16 + hdrBytes.byteLength;
  headerObj.sections.frame_offsets_u64.offset = headerEnd;
  hdrBytes = Buffer.from(JSON.stringify(headerObj), 'utf8');
  if (16 + hdrBytes.byteLength !== headerEnd) {
    headerEnd = 16 + hdrBytes.byteLength;
    headerObj.sections.frame_offsets_u64.offset = headerEnd;
    hdrBytes = Buffer.from(JSON.stringify(headerObj), 'utf8');
  }
  const meta = new Uint8Array(headerEnd + offsetsBuf.byteLength);
  meta.set(Buffer.from('FSTX0001', 'ascii'), 0);
  new DataView(meta.buffer).setBigUint64(8, BigInt(hdrBytes.byteLength), true);
  meta.set(hdrBytes, 16);
  meta.set(offsetsBuf, headerEnd);
  return { meta, frames };
}

/** Build a valid csr-v2 binary graph for an undirected chain 0 - 1 - ... - (n-1). */
function buildChainCsrV2(nodeCount: number): {
  bytes: Uint8Array;
  edgeCount: number;
  directoryBytes: number;
  stride: number;
} {
  const fwd: Array<Array<{ to: number; pred: number; weightQ16: number }>> = Array.from(
    { length: nodeCount },
    () => [],
  );
  const rev: Array<Array<{ to: number; pred: number; weightQ16: number }>> = Array.from(
    { length: nodeCount },
    () => [],
  );
  for (let i = 0; i < nodeCount - 1; i++) {
    fwd[i]!.push({ to: i + 1, pred: 0, weightQ16: 65535 });
    rev[i + 1]!.push({ to: i, pred: 0, weightQ16: 65535 });
  }
  const edgeCount = nodeCount - 1;
  const dirBytes = (nodeCount + 1) * 16;
  const stride = dirBytes + edgeCount * 33;
  const out = new Uint8Array(stride * 2);
  const dv = new DataView(out.buffer);

  const writeHalf = (halfBase: number, adj: typeof fwd, inverse: boolean) => {
    let off = 0;
    for (let u = 0; u < nodeCount; u++) {
      const list = adj[u]!;
      const dirPos = halfBase + u * 16;
      dv.setBigUint64(dirPos, BigInt(off), true);
      dv.setUint32(dirPos + 8, list.length, true);
      dv.setUint32(dirPos + 12, list.length, true);
      for (const edge of list) {
        const recPos = halfBase + dirBytes + off * 33;
        dv.setUint32(recPos, edge.to, true);
        let attrs = BigInt(edge.pred) | ATTR_CURRENT;
        if (inverse) attrs |= ATTR_INVERSE;
        else attrs |= ATTR_ASSERTED;
        attrs |= 2020n << 16n;
        attrs |= BigInt(OPEN_ENDED_YEAR) << 32n;
        attrs |= BigInt(edge.weightQ16) << 48n;
        dv.setBigUint64(recPos + 4, attrs, true);
        out[recPos + 32] = 0;
        off += 1;
      }
    }
    const endPos = halfBase + nodeCount * 16;
    dv.setBigUint64(endPos, BigInt(off), true);
    dv.setUint32(endPos + 8, 0, true);
    dv.setUint32(endPos + 12, 0, true);
  };

  writeHalf(0, fwd, false);
  writeHalf(stride, rev, true);
  return { bytes: out, edgeCount, directoryBytes: dirBytes, stride };
}

/** Build a valid FSGX0001 sidecar with selectable audienceScope. */
function buildFsgxSidecar(
  nodes: number,
  halfEdges: number,
  graphSha256: string,
  audienceScope: 'public' | 'enclave_private',
): { bytes: Uint8Array; headerBytes: number } {
  const align64 = (n: number) => (n % 64 === 0 ? n : n + (64 - (n % 64)));
  const mkHdr = (secOffset: number) =>
    Buffer.from(
      JSON.stringify({
        format: 'graph_ext_meta_v1',
        schemaVersion: 1,
        nodes,
        halfEdges,
        graphSha256,
        audienceScope,
        sections: {
          node_hub_class_u8: { offset: secOffset, nbytes: nodes },
        },
      }),
      'utf8',
    );
  let hdrBuf = mkHdr(0);
  let secOffset = align64(16 + hdrBuf.byteLength);
  hdrBuf = mkHdr(secOffset);
  if (align64(16 + hdrBuf.byteLength) !== secOffset) {
    secOffset = align64(16 + hdrBuf.byteLength);
    hdrBuf = mkHdr(secOffset);
  }
  const headerBytes = 16 + hdrBuf.byteLength;
  const totalBytes = align64(secOffset + nodes);
  const out = new Uint8Array(totalBytes);
  out.set(Buffer.from('FSGX0001', 'ascii'), 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(8, hdrBuf.byteLength, true);
  dv.setUint32(12, crc32c(hdrBuf) >>> 0, true);
  out.set(hdrBuf, 16);
  return { bytes: out, headerBytes };
}

/** Synthetic FSEK0002 WASM double for nodeKey -> nodeId mapping while keeping real CSR/FSTX/FSGX paths. */
function createWasmWithNodeKeys(keyToNode: Map<string, number>) {
  return Object.assign(Object.create(wasm), {
    ExactKeyV2RangeHandle: {
      fromMetaBytes(rawBytes: Uint8Array) {
        const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
        const hdrLen = Number(dv.getBigUint64(8, true));
        const hdr = JSON.parse(new TextDecoder().decode(rawBytes.subarray(16, 16 + hdrLen)));
        return {
          metaJson: () => JSON.stringify(hdr),
          planLookupRangesJson: (queryKey: string) => {
            const hit = keyToNode.has(queryKey);
            return JSON.stringify(
              hit
                ? { hit: true, pageRanges: [{ pageId: 0, start: 0, end: 4096 }] }
                : { hit: false, pageRanges: [] },
            );
          },
          planFollowupRangesJson: () => JSON.stringify({ needsExt: false, extRanges: [] }),
          resolveFromSlicesJson: (queryKey: string) => {
            const id = keyToNode.get(queryKey);
            return JSON.stringify({
              pins: id === undefined ? [] : [{ docIdx: id, key: queryKey, matchKind: 'exact' }],
            });
          },
          free() {},
        };
      },
    },
  });
}

function buildGraphBucketFixture(opts: {
  audienceScope?: 'public' | 'enclave_private';
  manifestFsgxScope?: 'public' | 'enclave_private';
}) {
  const nodeCount = 7; // Chain 0 -> 1 -> 2 -> 3 -> 4 -> 5 -> 6 (6 hops max).
  const csr = buildChainCsrV2(nodeCount);
  const graphSha = sha256Hex(csr.bytes);
  const nodeDocs = Array.from({ length: nodeCount }, (_, i) =>
    JSON.stringify({
      nodeIndex: 0,
      dataset: 'nodes',
      key: [`N-${i}`],
      external: false,
    }),
  );
  const fstx = buildFstx(nodeDocs);
  const pages = new Uint8Array(4096);
  const pagesSha = sha256Hex(pages);
  const fsekMetaHdr = Buffer.from(
    JSON.stringify({
      numDocs: nodeCount,
      pageBytes: 4096,
      numPages: 1,
      pagesBytes: 4096,
      pagesSha256: pagesSha,
      extBytes: 0,
      extSha256: '',
    }),
    'utf8',
  );
  const fsekMeta = new Uint8Array(16 + fsekMetaHdr.byteLength);
  fsekMeta.set(Buffer.from('FSEK0002', 'ascii'), 0);
  new DataView(fsekMeta.buffer).setBigUint64(8, BigInt(fsekMetaHdr.byteLength), true);
  fsekMeta.set(fsekMetaHdr, 16);

  const keyToNode = new Map<string, number>();
  for (let i = 0; i < nodeCount; i++) {
    keyToNode.set(`0\x1fN-${i}`, i);
    keyToNode.set(`N-${i}`, i);
  }

  const assets: Record<string, unknown> = {
    graph: { url: 'graph.bin', nbytes: csr.bytes.byteLength, sha256: `sha256:${graphSha}` },
    textMeta: {
      url: 'text.meta.bin',
      nbytes: fstx.meta.byteLength,
      sha256: `sha256:${sha256Hex(fstx.meta)}`,
    },
    textFrames: {
      url: 'text.frames.bin',
      nbytes: fstx.frames.byteLength,
      sha256: `sha256:${sha256Hex(fstx.frames)}`,
    },
    exactKeysV2Meta: {
      url: 'exact_keys_v2.meta.bin',
      nbytes: fsekMeta.byteLength,
      sha256: `sha256:${sha256Hex(fsekMeta)}`,
    },
    exactKeysV2Pages: {
      url: 'exact_keys_v2.pages.bin',
      nbytes: pages.byteLength,
      sha256: `sha256:${pagesSha}`,
    },
  };

  const prefix = 'harbor/graph-v1';
  const exactNodeDocs = Array.from({ length: nodeCount }, (_, i) =>
    JSON.stringify({
      indexName: 'by_node_id',
      canonicalKey: `N-${i}`,
      primaryKey: [`N-${i}`],
      matchedKey: [`N-${i}`],
      keyKind: 'primary',
      status: 'active',
      successorKey: null,
      payload: { node_id: `N-${i}` },
    }),
  );
  const exactFstx = buildFstx(exactNodeDocs);
  const exactAssets = {
    exactKeysV2Meta: assets.exactKeysV2Meta,
    exactKeysV2Pages: assets.exactKeysV2Pages,
    textMeta: {
      url: 'text.meta.bin',
      nbytes: exactFstx.meta.byteLength,
      sha256: `sha256:${sha256Hex(exactFstx.meta)}`,
    },
    textFrames: {
      url: 'text.frames.bin',
      nbytes: exactFstx.frames.byteLength,
      sha256: `sha256:${sha256Hex(exactFstx.frames)}`,
    },
  };
  const exactPrefix = 'harbor/exact-v1';
  const objs = new Map<string, Uint8Array>([
    [`${prefix}/graph.bin`, csr.bytes],
    [`${prefix}/text.meta.bin`, fstx.meta],
    [`${prefix}/text.frames.bin`, fstx.frames],
    [`${prefix}/exact_keys_v2.meta.bin`, fsekMeta],
    [`${prefix}/exact_keys_v2.pages.bin`, pages],
    [`${exactPrefix}/text.meta.bin`, exactFstx.meta],
    [`${exactPrefix}/text.frames.bin`, exactFstx.frames],
    [`${exactPrefix}/exact_keys_v2.meta.bin`, fsekMeta],
    [`${exactPrefix}/exact_keys_v2.pages.bin`, pages],
  ]);

  const graphManifest: Record<string, unknown> = {
    schema_version: 'ddk-search-graph-v2',
    catalog: CATALOG,
    format: 'csr-v2',
    nodes: nodeCount,
    edges: csr.edgeCount,
    directoryBytes: csr.directoryBytes,
    stride: csr.stride,
    nodeTables: [{ nodeIndex: 0, external: false, dataset: 'nodes', key: ['node_id'] }],
    edgeTypes: [
      {
        edgeTypeId: 0,
        id: 'rel:links',
        sourceNode: 0,
        targetNode: 0,
        crossCatalogStub: false,
      },
    ],
    assets,
  };

  if (opts.audienceScope) {
    const fsgx = buildFsgxSidecar(nodeCount, csr.edgeCount * 2, graphSha, opts.audienceScope);
    objs.set(`${prefix}/graph.fsgx`, fsgx.bytes);
    assets.graphExtMeta = {
      url: 'graph.fsgx',
      nbytes: fsgx.bytes.byteLength,
      sha256: `sha256:${sha256Hex(fsgx.bytes)}`,
    };
    graphManifest.fsgxHeaderBytes = fsgx.headerBytes;
    if (opts.manifestFsgxScope) {
      graphManifest.fsgxAudienceScope = opts.manifestFsgxScope;
    }
  }

  objs.set(`${prefix}/graph_manifest.json`, Buffer.from(JSON.stringify(graphManifest), 'utf8'));

  const catalogManifest: SearchGraphManifestV2 = {
    schema_version: 'ddk-search-graph-v2',
    catalog: CATALOG,
    catalogSha256: CATALOG_SHA,
    capabilities: ['sparse', 'hybrid', 'facets', 'exact_resolve', 'graph_neighbors', 'graph_paths'],
    planes: {
      exactKeys: [
        {
          dataset: 'nodes',
          datasetId: 'urn:example:nodes',
          versionId: 'v1',
          key: ['node_id'],
          index: 'exact-v1',
          rows: nodeCount,
          lookupIndexes: [
            {
              name: 'by_node_id',
              fields: ['node_id'],
              keyEncoding: 'raw',
              cardinality: 'one-to-one',
            },
          ],
        },
      ],
      graph: {
        index: 'graph-v1',
        nodes: nodeCount,
        edges: csr.edgeCount,
        nodeTables: graphManifest.nodeTables as Record<string, unknown>[],
        edgeTypes: graphManifest.edgeTypes as Record<string, unknown>[],
      },
    },
  };
  objs.set('harbor/current.json', Buffer.from(JSON.stringify(catalogManifest), 'utf8'));

  const exactManifest = {
    schema_version: 'ddk-search-graph-v2',
    catalog: CATALOG,
    dataset: 'nodes',
    datasetId: 'urn:example:nodes',
    versionId: 'v1',
    key: ['node_id'],
    rows: nodeCount,
    lookupIndexes: catalogManifest.planes.exactKeys![0]!.lookupIndexes,
    assets: exactAssets,
  };
  objs.set(
    'harbor/exact-v1/exact_manifest.json',
    Buffer.from(JSON.stringify(exactManifest), 'utf8'),
  );

  return { bucket: makeMockR2Bucket(objs), keyToNode, objs, graphManifest };
}

test('engine-factory instantiates real worker-full vpack-wasm and serves resolve, neighbors, 1..6 hop BiBFS, >6 rejection, and fail-closed search', async () => {
  assert.equal(limits.maxHops, 6);
  const fixture = buildGraphBucketFixture({});
  const hybridWasm = createWasmWithNodeKeys(fixture.keyToNode);
  const engine = createDdkEngine({ wasm: hybridWasm });
  const worker = searchGraphWorker(engine);

  // Confirm real vpack-wasm binary supports worker-full features (`ExactKeyV2RangeHandle`, `coalesceByteRangesDpWasm`).
  assert.equal(typeof wasm.ExactKeyV2RangeHandle.fromMetaBytes, 'function');
  assert.equal(typeof wasm.coalesceByteRangesDpWasm, 'function');
  assert.ok(Array.isArray(engine.capabilities) && engine.capabilities.includes('dates'));
  assert.ok(SHA256_RE.test(CATALOG_SHA));

  // Capabilities reflect what the manifest planes and engine actually expose.
  const capsRes = await worker.fetch(
    new Request('https://index.example/harbor/capabilities'),
    { ROW_SEARCH_BUCKET: fixture.bucket },
    {},
  );
  assert.equal(capsRes.status, 200);
  const caps = (await capsRes.json()) as { capabilities: string[] };
  assert.deepEqual(caps.capabilities, ['exact_resolve', 'graph_neighbors', 'graph_paths']);

  // Resolve route works through engine.mjs adapter + FSTX0001 hydration.
  const resolveRes = await worker.fetch(
    new Request('https://index.example/harbor/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        dataset: 'nodes',
        indexName: 'by_node_id',
        key: 'N-3',
      }),
    }),
    { ROW_SEARCH_BUCKET: fixture.bucket },
    {},
  );
  assert.equal(resolveRes.status, 200, await resolveRes.clone().text());
  const resolved = (await resolveRes.json()) as { matches: Array<{ matchedKey: string[] }> };
  assert.equal(resolved.matches.length, 1);

  // Neighbors returns 1-hop outgoing edge from N-0 -> N-1.
  const nbrRes = await worker.fetch(
    new Request('https://index.example/harbor/graph/neighbors', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        node: { dataset: 'nodes', key: ['N-0'] },
        direction: 'out',
        limit: 10,
      }),
    }),
    { ROW_SEARCH_BUCKET: fixture.bucket },
    {},
  );
  assert.equal(nbrRes.status, 200, await nbrRes.clone().text());
  const nbr = (await nbrRes.json()) as { neighbors: Array<{ target: { key: string[] } }> };
  assert.equal(nbr.neighbors.length, 1);
  assert.deepEqual(nbr.neighbors[0]?.target.key, ['N-1']);

  // Verify 1..6 hop targeted Balanced BiBFS succeeds along N-0 -> ... -> N-k.
  for (let hop = 1; hop <= 6; hop++) {
    const res = await worker.fetch(
      new Request('https://index.example/harbor/graph/paths', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          start: { dataset: 'nodes', key: ['N-0'] },
          target: { dataset: 'nodes', key: [`N-${hop}`] },
          direction: 'out',
          maxHops: hop,
          limit: 5,
        }),
      }),
      { ROW_SEARCH_BUCKET: fixture.bucket },
      {},
    );
    assert.equal(res.status, 200, `hop=${hop}: ${await res.clone().text()}`);
    const body = (await res.json()) as {
      paths: Array<{ hops: Array<{ target: { key: string[] } }> }>;
      rangeGets: { total: number };
    };
    assert.equal(body.paths.length, 1, `expected 1 path for hop=${hop}`);
    assert.equal(body.paths[0]?.hops.length, hop);
    assert.deepEqual(body.paths[0]?.hops.at(-1)?.target.key, [`N-${hop}`]);
    assert.ok(body.rangeGets.total <= 45, `hop=${hop} exceeded subrequest budget`);
  }

  // maxHops = 7 fails closed with HTTP 400.
  const tooDeep = await worker.fetch(
    new Request('https://index.example/harbor/graph/paths', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        start: { dataset: 'nodes', key: ['N-0'] },
        target: { dataset: 'nodes', key: ['N-6'] },
        maxHops: 7,
      }),
    }),
    { ROW_SEARCH_BUCKET: fixture.bucket },
    {},
  );
  assert.equal(tooDeep.status, 400);

  // Target mismatch with targetDataset fails closed with HTTP 400.
  const mismatch = await worker.fetch(
    new Request('https://index.example/harbor/graph/paths', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        start: { dataset: 'nodes', key: ['N-0'] },
        target: { dataset: 'nodes', key: ['N-2'] },
        targetDataset: 'other',
        maxHops: 2,
      }),
    }),
    { ROW_SEARCH_BUCKET: fixture.bucket },
    {},
  );
  assert.equal(mismatch.status, 400);

  // Search route fails closed (404) when the manifest has no search tables.
  const realEngine = createDdkEngine({ wasm });
  const missingSearchRes = await searchGraphWorker(realEngine).fetch(
    new Request('https://index.example/harbor', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'icebreaker', matching: 'all', limit: 5, page: 1 }),
    }),
    { ROW_SEARCH_BUCKET: fixture.bucket },
    {},
  );
  assert.equal(missingSearchRes.status, 404);

  // Search route executes real worker.mjs handler and fails closed (503) when range_manifest.json is missing.
  const searchObjs = new Map(fixture.objs);
  searchObjs.set(
    'harbor/current.json',
    Buffer.from(
      JSON.stringify({
        schema_version: 'ddk-search-graph-v2',
        catalog: CATALOG,
        catalogSha256: CATALOG_SHA,
        capabilities: ['sparse', 'dates'],
        planes: {
          search: [
            {
              dataset: 'nodes',
              datasetId: 'urn:example:nodes',
              versionId: 'v1',
              key: ['node_id'],
              title: 'node_id',
              text: ['node_id'],
              index: 'search-v1',
              rows: 7,
              long: 0,
            },
          ],
        },
      }),
      'utf8',
    ),
  );
  const searchCapsRes = await searchGraphWorker(realEngine).fetch(
    new Request('https://index.example/harbor/capabilities'),
    { ROW_SEARCH_BUCKET: makeMockR2Bucket(searchObjs) },
    {},
  );
  assert.equal(searchCapsRes.status, 200);
  const searchCaps = (await searchCapsRes.json()) as { capabilities: string[] };
  assert.ok(searchCaps.capabilities.includes('dates'));
  const workerSearchRes = await searchGraphWorker(realEngine).fetch(
    new Request('https://index.example/harbor', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'icebreaker', matching: 'all', limit: 5, page: 1 }),
    }),
    { ROW_SEARCH_BUCKET: makeMockR2Bucket(searchObjs) },
    {},
  );
  assert.equal(workerSearchRes.status, 503);
});

test('engine-factory fails closed with 403 disclosure_refused on enclave_private FSGX0001 sidecar', async () => {
  for (const manifestFsgxScope of ['enclave_private', 'public', undefined] as const) {
    const fixture = buildGraphBucketFixture({
      audienceScope: 'enclave_private',
      manifestFsgxScope,
    });
    const engine = createDdkEngine({ wasm: createWasmWithNodeKeys(fixture.keyToNode) });
    const worker = searchGraphWorker(engine);

    const res = await worker.fetch(
      new Request('https://index.example/harbor/graph/paths', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          start: { dataset: 'nodes', key: ['N-0'] },
          target: { dataset: 'nodes', key: ['N-2'] },
          maxHops: 2,
          fsgxPolicy: { blockConduitTransit: true },
        }),
      }),
      { ROW_SEARCH_BUCKET: fixture.bucket },
      {},
    );
    assert.equal(
      res.status,
      403,
      `expected 403 for manifestFsgxScope=${String(manifestFsgxScope)}, got ${res.status}: ${await res.clone().text()}`,
    );
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, 'disclosure_refused');
  }
});

test('the search server keeps no logs, because the engine logs the words of a search that finds nothing', () => {
  const path = resolve(HERE, '../../search-server/wrangler.jsonc');
  const { config, error } = ts.parseConfigFileTextToJson(path, readFileSync(path, 'utf8'));
  assert.equal(error, undefined);
  assert.equal(config.observability.enabled, undefined);
  assert.equal(config.observability.logs.enabled, false);
});
