import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { unstable_dev } from 'wrangler';

const viewer = new URL('../../', import.meta.url);

test('the built Cloudflare Worker serves GET /api/catalogs and zero-eval GET/POST /api/mcp', async () => {
  execFileSync(process.execPath, ['node_modules/astro/bin/astro.mjs', 'build'], {
    cwd: fileURLToPath(viewer),
    env: { ...process.env, DDK_ASTRO_ADAPTER: 'cloudflare' },
    timeout: 60_000,
  });

  // Verify zero Ajv imports/codegen exist anywhere in the built Cloudflare Worker chunks,
  // and zero dynamic new Function() eval exists in the MCP chunk.
  const chunksDir = fileURLToPath(new URL('dist/server/chunks/', viewer));
  const allChunks = readdirSync(chunksDir).filter((name) => name.endsWith('.mjs'));
  const mcpChunks = allChunks.filter((name) => /^mcp_.*\.mjs$/.test(name));
  assert.ok(mcpChunks.length > 0, 'Expected built Cloudflare MCP chunk in dist/server/chunks/');
  for (const chunk of allChunks) {
    const source = readFileSync(`${chunksDir}/${chunk}`, 'utf8');
    assert.ok(
      !/\bAjv\.compileSchema\b|\bnew Ajv\s*\(|from\s+['"]ajv['"]|require\(['"]ajv['"]\)/.test(
        source,
      ),
      `Cloudflare Worker chunk ${chunk} must not bundle or import Ajv`,
    );
  }
  for (const chunk of mcpChunks) {
    const source = readFileSync(`${chunksDir}/${chunk}`, 'utf8');
    assert.ok(
      !/\bnew Function\s*\(/.test(source),
      `Cloudflare MCP chunk ${chunk} must not contain dynamic new Function() eval`,
    );
  }

  const configUrl = new URL('dist/server/wrangler.json', viewer);
  const { services, ...config } = JSON.parse(readFileSync(configUrl, 'utf8'));
  assert.deepEqual(
    services,
    [
      { binding: 'QUERY_SERVER', service: 'ddk-query-server' },
      { binding: 'ROW_SEARCH', service: 'ddk-row-search' },
    ],
    'A deploy without these turns off SQL or row/graph search for assistants',
  );
  /* The query server is a Worker of its own that isn't running here, and Wrangler would wait for it. */
  const aloneUrl = new URL('dist/server/wrangler.alone.json', viewer);
  writeFileSync(aloneUrl, JSON.stringify(config));
  const worker = await unstable_dev(fileURLToPath(new URL(config.main, configUrl)), {
    config: fileURLToPath(aloneUrl),
    local: true,
    persist: false,
    // The site's own published list is on the network, which this test doesn't use.
    vars: { DDK_FEDERATION_URL: '' },
    logLevel: 'error',
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true, watch: false },
  });
  /* Asked at its own address. worker.fetch() names a made-up http host, which the site sends to https. */
  const ask = (path: string, init?: RequestInit) =>
    fetch(`http://${worker.address}:${worker.port}${path}`, init);
  try {
    const moved = await worker.fetch('/api/catalogs', { redirect: 'manual' });
    assert.equal(moved.status, 308, 'A visitor over http is sent to https');

    const catalogsRes = await ask('/api/catalogs');
    assert.equal(catalogsRes.status, 200, await catalogsRes.text());
    assert.equal(catalogsRes.headers.get('Access-Control-Allow-Origin'), null);

    // Public CORS endpoints must never crash with Astro v6 locals.runtime HTTP 500 under workerd.
    const expectedCsp = "frame-ancestors 'none'; base-uri 'none'; object-src 'none'";
    for (const corsPath of ['/api/search', '/api/facets', '/api/resolve', '/api/graph']) {
      const preflight = await ask(corsPath, { method: 'OPTIONS' });
      assert.equal(preflight.status, 204, `OPTIONS ${corsPath} must return 204 preflight`);
      assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*');
      assert.equal(preflight.headers.get('Content-Security-Policy'), expectedCsp);
      const res =
        corsPath === '/api/search'
          ? await ask(`${corsPath}?q=test`)
          : await ask(corsPath, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            });
      assert.notEqual(res.status, 500, `${corsPath} must not return HTTP 500 under workerd`);
      assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
      assert.equal(res.headers.get('Content-Security-Policy'), expectedCsp);
    }

    // GET /api/mcp returns HTTP 200 tool discovery without crashing under workerd CSP.
    const mcpGetRes = await ask('/api/mcp');
    assert.equal(mcpGetRes.status, 200);
    const mcpDiscovery = (await mcpGetRes.json()) as {
      protocol: string;
      tools: Array<{ name: string }>;
    };
    assert.equal(mcpDiscovery.protocol, 'mcp');
    assert.ok(mcpDiscovery.tools.some((t) => t.name === 'catalog_browse'));
    assert.ok(mcpDiscovery.tools.some((t) => t.name === 'catalog_ontology'));

    const postMcp = async (payload: Record<string, unknown>) => {
      const res = await ask('/api/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 200, `Expected HTTP 200 for ${String(payload.method)}`);
      return (await res.json()) as Record<string, any>;
    };

    // POST initialize
    const initJson = await postMcp({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'workerd-smoke', version: '1.0.0' },
      },
    });
    assert.equal(initJson.jsonrpc, '2.0');
    assert.equal(initJson.id, 1);
    assert.equal(initJson.error, undefined);
    assert.equal(initJson.result?.serverInfo?.name, 'ddk-catalog-mcp');

    // POST tools/list
    const listJson = await postMcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    assert.equal(listJson.error, undefined);
    const toolNames = (listJson.result?.tools ?? []).map((t: { name: string }) => t.name);
    assert.ok(toolNames.includes('catalog_browse'));
    assert.ok(toolNames.includes('catalog_ontology'));

    // POST tools/call catalog_browse
    const browseJson = await postMcp({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'catalog_browse', arguments: {} },
    });
    assert.equal(browseJson.error, undefined);
    assert.ok(Array.isArray(browseJson.result?.structuredContent?.catalogs?.catalogs));

    // POST tools/call catalog_ontology({ view: 'index' })
    const ontJson = await postMcp({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'catalog_ontology', arguments: { view: 'index' } },
    });
    assert.equal(ontJson.error, undefined);
    assert.ok(ontJson.result?.structuredContent?.summary !== undefined);
    assert.equal(ontJson.result?.structuredContent?.status, 'ok');

    // Malformed JSON POST returns HTTP 400 invalid_json (never HTTP 500).
    const badJsonRes = await ask('/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = (await badJsonRes.json()) as { error?: { code?: string } };
    assert.equal(badJsonBody.error?.code, 'invalid_json');
  } finally {
    await worker.stop();
  }
});
