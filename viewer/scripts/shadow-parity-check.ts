import assert from 'node:assert/strict';
import { exactObjectField } from '../src/domain/exact';
import { handleMcpRequest } from '../src/pages/api/mcp';
import { createPlatformContainer } from '../src/server/container';
import { buildCatalogMaps, getAllowed } from '../src/server/serenedb-policy';

const CT_ORIGIN = 'https://congressional-data.spicygov.ai';
const CT_POINTER = 'ddk-catalogs/congressional-tech/current.json';
const SR_ORIGIN = 'https://data.spicygov.ai';
const SR_POINTER = 'ddk-catalogs/spicy-regs/current.json';
const SERENEDB_URL = 'https://spicyengine.45.55.61.191.sslip.io';
const USER_AGENT = 'ddk-shadow-parity/1.0';

function unwrapExact(val: unknown): unknown {
  if (val && typeof val === 'object' && !Array.isArray(val) && '$number' in (val as Record<string, unknown>)) {
    return (val as Record<string, unknown>).$number;
  }
  return val;
}

async function fetchJsonDirect(url: string, payload?: unknown): Promise<any> {
  const res = await fetch(url, {
    method: payload !== undefined ? 'POST' : 'GET',
    headers: {
      accept: 'application/json',
      'user-agent': USER_AGENT,
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: payload !== undefined ? JSON.stringify(payload) : undefined,
    redirect: 'error',
  });
  assert.equal(res.status, 200, `Direct fetch ${url} returned HTTP ${res.status}`);
  return await res.json();
}

async function callMcpTool(
  deps: { access: any; store: any; searchEngine: any },
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<any> {
  const reply = (await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    },
    deps,
  )) as any;
  assert.equal(reply.error, undefined, `MCP ${name} JSON-RPC error: ${JSON.stringify(reply.error)}`);
  assert.ok(!reply.result?.isError, `MCP ${name} tool error: ${JSON.stringify(reply.result)}`);
  return reply.result.structuredContent;
}

async function main() {
  const container = createPlatformContainer({
    provider: 'cloudflare',
    env: {
      DDK_PLATFORM: 'cloudflare',
      DDK_SERENEDB_URL: SERENEDB_URL,
      DDK_CATALOG_REGISTRATIONS: JSON.stringify([
        {
          id: 'congressional-tech',
          prefix: '',
          publicBaseUrl: CT_ORIGIN,
          pointerKey: CT_POINTER,
          navigationLabel: 'Congressional Tech',
          searchSourceMap: {
            'archive-documents': {
              dataset: 'detail',
              keyFields: ['link_key'],
              keyEncoding: 'hex',
              allowSnippetFields: ['body'],
              snippetSourceFields: { title: [
                'archive_title', 'meeting_ref_title', 'usable_link_text', 'filename', 'link_text', 'package_id', 'link_key',
              ] },
            },
          },
        },
        {
          id: 'spicy-regs',
          prefix: '',
          publicBaseUrl: SR_ORIGIN,
          pointerKey: SR_POINTER,
          navigationLabel: 'SpicyRegs',
        },
      ]),
    },
  });

  const deps = {
    access: container.catalogService as any,
    store: container.catalogService,
    searchEngine: container.searchEngine,
  };

  const listed = await container.catalogService.list();
  assert.deepEqual(
    listed.catalogs.map((c: any) => c.id).sort(),
    ['congressional-tech', 'spicy-regs'],
  );

  const ctSnap = await container.catalogService.snapshot('congressional-tech');
  const srSnap = await container.catalogService.snapshot('spicy-regs');
  assert.equal(ctSnap.catalog.datasets.length, 35, 'Expected 35 CT datasets');
  assert.equal(srSnap.catalog.datasets.length, 40, 'Expected 40 SR datasets');

  const mcpList = await callMcpTool(deps, 1, 'catalog_browse', {});
  assert.equal(mcpList.catalogs.catalogs.length, 2);
  const mcpCtBrowse = await callMcpTool(deps, 2, 'catalog_browse', { catalogId: 'congressional-tech' });
  assert.equal(mcpCtBrowse.datasets.length, 35);
  const mcpSrBrowse = await callMcpTool(deps, 3, 'catalog_browse', { catalogId: 'spicy-regs' });
  assert.equal(mcpSrBrowse.datasets.length, 40);

  const tableChecks: Array<{
    catalogId: string;
    dataset: string;
    requiredCols: string[];
  }> = [
    { catalogId: 'congressional-tech', dataset: 'meetings', requiredCols: ['event_id', 'title'] },
    { catalogId: 'congressional-tech', dataset: 'witnesses', requiredCols: ['witness_key', 'event_id', 'name', 'page_url'] },
    { catalogId: 'congressional-tech', dataset: 'committees', requiredCols: ['system_code', 'name'] },
    { catalogId: 'congressional-tech', dataset: 'detail', requiredCols: ['link_key', 'title', 'saved_body'] },
    { catalogId: 'spicy-regs', dataset: 'congress-bills', requiredCols: ['bill_id', 'congress', 'title'] },
    { catalogId: 'spicy-regs', dataset: 'members', requiredCols: ['bioguide_id', 'name_last'] },
    { catalogId: 'spicy-regs', dataset: 'roll-call-votes', requiredCols: ['vote_id', 'congress', 'roll_number'] },
    { catalogId: 'spicy-regs', dataset: 'amendments', requiredCols: ['amendment_id', 'congress'] },
    { catalogId: 'spicy-regs', dataset: 'nominations', requiredCols: ['nomination_id', 'congress'] },
    { catalogId: 'spicy-regs', dataset: 'committee-assignments', requiredCols: ['bioguide_id', 'system_code'] },
    { catalogId: 'spicy-regs', dataset: 'federal-register', requiredCols: ['document_number', 'title'] },
    { catalogId: 'spicy-regs', dataset: 'agency-lifecycle-stats', requiredCols: ['agency_code', 'rules'] },
    { catalogId: 'spicy-regs', dataset: 'proceedings', requiredCols: ['proceeding_id', 'title'] },
  ];

  const readReceipts: Record<string, any> = {};
  let mcpReqId = 10;

  for (const check of tableChecks) {
    const snap = check.catalogId === 'congressional-tech' ? ctSnap : srSnap;
    const ds = snap.catalog.datasets.find((d) => d.alias === check.dataset);
    assert.ok(ds, `Missing dataset ${check.dataset} in ${check.catalogId}`);
    const ver = snap.catalog.versions.find((v) => v.dataset === ds.alias);
    assert.ok(ver, `Missing version for ${check.dataset}`);
    const rep = snap.catalog.representations.find((r) => r.version === ver.id);
    assert.ok(rep, `Missing representation for ${check.dataset}`);

    // Verify all declared required columns exist in catalog definition (some tables have >1 column variations)
    const directRead = (await container.catalogService.read({
      catalogId: check.catalogId,
      catalogSha256: snap.identity.catalogSha256,
      datasetId: ds.id,
      versionId: ver.id,
      representationId: rep.id,
      limit: 3,
      offset: 0,
    })) as any;

    assert.equal(directRead.status, 'ok', `Direct read failed on ${check.catalogId}/${check.dataset}: ${directRead.reason}`);
    assert.ok(directRead.rows.length >= 1, `Expected rows on ${check.catalogId}/${check.dataset}`);
    assert.ok(directRead.readEvidence?.details?.rangeRequests >= 1, `Expected HTTP Range telemetry on ${check.dataset}`);

    for (const reqCol of check.requiredCols) {
      assert.ok(
        directRead.columns.includes(reqCol),
        `Expected column ${reqCol} in ${check.catalogId}/${check.dataset}; got ${JSON.stringify(directRead.columns.slice(0, 15))}`,
      );
    }

    const mcpRead = await callMcpTool(deps, mcpReqId++, 'catalog_read', {
      catalogId: check.catalogId,
      dataset: check.dataset,
      limit: 3,
      offset: 0,
    });
    assert.equal(mcpRead.status, 'ok');
    assert.equal(mcpRead.rows.length, directRead.rows.length);
    assert.deepEqual(mcpRead.rows[0], directRead.rows[0], `MCP vs Viewer row mismatch on ${check.catalogId}/${check.dataset}`);

    const firstRow = directRead.rows[0];
    const primaryPreview: Record<string, unknown> = {};
    for (const col of check.requiredCols) {
      primaryPreview[col] = unwrapExact(exactObjectField(firstRow, col));
    }
    readReceipts[`${check.catalogId}/${check.dataset}`] = {
      rowCount: rep.rowCount ?? null,
      returned: directRead.returned,
      rangeRequests: directRead.readEvidence.details.rangeRequests,
      bytesFetched: directRead.readEvidence.details.bytesFetched,
      sample: primaryPreview,
    };
  }

  // SereneDB direct vs Viewer SearchClient vs MCP catalog_search parity
  const directHealth = await fetchJsonDirect(`${SERENEDB_URL}/v1/health`);
  const directCatalogs = await fetchJsonDirect(`${SERENEDB_URL}/v1/catalogs`);
  assert.equal(directHealth.ok, true);
  assert.equal(directHealth.serenedb?.connected, true);
  assert.equal(directHealth.index?.documents, directCatalogs.records);
  assert.ok(directCatalogs.records > 300_000, `Unexpected SereneDB record count: ${directCatalogs.records}`);
  assert.ok(
    JSON.stringify(ctSnap.catalog).includes(String(directHealth.release_id)),
    `CT bridge catalog does not bind SereneDB release ${directHealth.release_id}`,
  );

  const queryPayload = { query: 'appropriations', limit: 5, page: 1 };
  const directSearch = await fetchJsonDirect(`${SERENEDB_URL}/v1/search`, {
    ...queryPayload,
    must: [],
    sort: 'relevance',
    matching: 'all',
    date_from: null,
    date_to: null,
    filters: {},
  });
  const viewerSearch = (await container.searchEngine.search(
    queryPayload,
    { snapshot: ctSnap, audience: ctSnap.audience },
  )) as any;
  const mcpSearch = await callMcpTool(deps, mcpReqId++, 'catalog_search', {
    catalogId: 'congressional-tech',
    query: 'appropriations',
    limit: 5,
    page: 1,
  });

  assert.equal(directCatalogs.preparedFields.key, 'member_key');
  assert.equal(directCatalogs.preparedFields.date_default, 'document_date');
  assert.ok(directCatalogs.dateFields.some(({ name }: { name: string }) => name === 'document_date'));
  assert.equal(viewerSearch.status, 'succeeded');
  assert.equal(mcpSearch.status, 'succeeded');
  assert.equal(viewerSearch.results.length, directSearch.results.length);
  assert.equal(mcpSearch.results.length, directSearch.results.length);
  assert.ok(directSearch.results.length === 5, `Expected 5 SereneDB hits, got ${directSearch.results.length}`);

  const { preparedFields } = directCatalogs;
  assert.deepEqual(preparedFields.text, ['body']);
  assert.equal(preparedFields.title, 'title');
  const maps = buildCatalogMaps(ctSnap, ctSnap.audience);
  const grants = getAllowed(maps, 'detail', directCatalogs);
  const titleSources = maps.sourceTargets.get('archive-documents')?.snippetSourceFields?.title;
  assert.ok(titleSources?.length);
  const titleGranted = titleSources.every((column) => grants?.has(column));

  const searchComparisons = directSearch.results.map((dh: any, i: number) => {
    const vh = viewerSearch.results[i];
    const mh = mcpSearch.results[i];
    assert.equal(vh.id, dh.id, `Viewer hit[${i}] id mismatch`);
    assert.equal(mh.id, dh.id, `MCP hit[${i}] id mismatch`);
    assert.equal(vh.member_key, dh.member_key);
    for (const hit of [vh, mh]) {
      if (grants?.has('source_url')) {
        assert.equal(hit.source_url, dh.source_url);
      } else {
        assert.equal(Object.hasOwn(hit, 'source_url'), false, 'source_url');
      }
      for (const field of ['score', 'page', 'page_end', 'page_url', 'page_end_url', 'passage_url', 'passage']) {
        assert.equal(Object.hasOwn(hit, field), false, field);
        if (hit.snippet) assert.equal(Object.hasOwn(hit.snippet, field), false, `snippet.${field}`);
      }
      if (titleGranted && ['body', 'title'].includes(dh.snippet?.field)) {
        assert.equal(hit.snippet?.redacted, undefined);
        assert.equal(hit.snippet?.text, dh.snippet.text);
      } else if (dh.snippet) {
        assert.deepEqual(hit.snippet, { redacted: true, text: '', highlights: [] });
      }
    }
    assert.deepEqual(vh.locator?.catalogId, 'congressional-tech');
    assert.deepEqual(vh.locator?.dataset, 'detail');
    assert.match(dh.member_key, /^(?:[0-9a-f]{2})+$/);
    for (const hit of [vh, mh]) {
      assert.deepEqual(hit.locator?.primaryKey, { link_key: dh.member_key });
      assert.equal(hit.locator?.versionId, null);
    }
    return {
      id: dh.id,
      member_key: dh.member_key,
      source_url: dh.source_url,
      locator_version: vh.locator.versionId,
    };
  });

  console.log(
    JSON.stringify(
      {
        status: 'ok',
        catalogs: { ct_datasets: ctSnap.catalog.datasets.length, sr_datasets: srSnap.catalog.datasets.length },
        tables_verified: Object.keys(readReceipts).length,
        read_receipts: readReceipts,
        serenedb: {
          url: SERENEDB_URL,
          release_id: directHealth.release_id,
          records: directCatalogs.records,
          query: queryPayload.query,
          hits_matched: searchComparisons.length,
          top_hit: searchComparisons[0],
        },
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
