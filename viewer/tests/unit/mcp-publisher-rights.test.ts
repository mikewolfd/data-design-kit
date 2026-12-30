import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { CatalogSnapshot } from '../../src/domain/types';
import { PUBLISHER_DISCOVERY } from '../../src/features/publisher-metadata';
import { handleMcpRequest, type McpDeps } from '../../src/pages/api/mcp';

const ASSEMBLY = 'urn:ddk:catalog:assembly';

function buildFixtureSnapshot(): {
  snapshot: CatalogSnapshot;
  targetAlias: string;
  plainAlias: string;
} {
  const catalog = JSON.parse(
    readFileSync(
      new URL('../../fixtures/applications/spicy-regs/catalog.ddk.json', import.meta.url),
      'utf8',
    ),
  );
  const assembly = catalog.extensions[ASSEMBLY] as {
    datasetDefinitions: CatalogSnapshot['definitions'];
    projectExtensions: Array<Record<string, unknown>>;
  };
  for (const row of assembly.projectExtensions) {
    if (row.extensions && typeof row.extensions === 'object') {
      delete (row.extensions as Record<string, unknown>)[PUBLISHER_DISCOVERY];
    }
  }
  const visible = catalog.datasets.filter(
    (d: Record<string, unknown>) => d.disclosure !== 'withheld',
  );
  const target = visible[0];
  const plain = visible[1];
  assembly.projectExtensions.push({
    project: catalog.project,
    namespace: '',
    extensions: {
      [PUBLISHER_DISCOVERY]: {
        schemaVersion: 1,
        records: [
          {
            target: {
              kind: 'dataset',
              datasetId: target.id,
              definition: {
                contractId: target.definition.contractId,
                version: target.definition.version,
                object: target.definition.object,
                sourceSha256: target.definition.source.sha256,
              },
            },
            publishers: [{ name: 'Federal Election Commission', url: 'https://www.fec.gov/' }],
            terms: [
              {
                label:
                  'U.S. federal government work (17 U.S.C. § 105); see statutory restrictions in cautions',
                scope: 'data',
                url: 'https://www.law.cornell.edu/uscode/text/17/105',
              },
            ],
            cautions: [
              {
                summary:
                  '52 U.S.C. 30111(a)(4): commercial or solicitation use of contributor information is prohibited.',
                details:
                  'Candidate/committee identity metadata only; itemized contributor tables are excluded.',
              },
            ],
            citation: {
              text: 'Federal Election Commission bulk release via SpicyEntities.',
              originalIdentifier: 'urn:fec:bulk:candidates',
            },
          },
        ],
      },
    },
  });
  const snapshot: CatalogSnapshot = {
    id: 'test-rights',
    catalogId: catalog.id,
    identity: {
      catalogSha256: 'a'.repeat(64),
      lockSha256: 'b'.repeat(64),
    },
    catalog,
    definitions: assembly.datasetDefinitions,
    capabilities: { read: false },
  } as unknown as CatalogSnapshot;
  return { snapshot, targetAlias: target.alias, plainAlias: plain.alias };
}

function makeDeps(snapshot: CatalogSnapshot): McpDeps {
  return {
    store: {
      list: async () => ({ catalogs: [] }) as never,
      snapshot: async () => snapshot,
    },
    access: {
      read: async () => {
        throw new Error('unexpected read');
      },
      query: async () => {
        throw new Error('unexpected query');
      },
      sql: async () => {
        throw new Error('unexpected sql');
      },
    },
  };
}

async function callBrowse(deps: McpDeps, args: Record<string, unknown>) {
  const response = await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'catalog_browse', arguments: args },
    },
    deps,
  );
  const result = (
    response as {
      result: { structuredContent?: Record<string, unknown>; content?: Array<{ text: string }> };
    }
  ).result;
  if (result.structuredContent) return result.structuredContent;
  return JSON.parse(result.content?.[0]?.text ?? '{}') as Record<string, unknown>;
}

test('catalog_browse never pairs a file restriction with blanket catalog terms', async () => {
  const catalog = JSON.parse(
    readFileSync(new URL('../../fixtures/grants/catalog.ddk.json', import.meta.url), 'utf8'),
  );
  const assembly = catalog.extensions[ASSEMBLY];
  const defaults = {
    terms: [{ label: 'Public domain', scope: 'data' }],
    publishers: [{ name: 'Records Office' }],
  };
  const terms = [{ label: 'Research only', scope: 'data' }];
  const target = {
    kind: 'representation',
    datasetId: 'urn:ddk-viewer:fixture:grants:dataset:programs',
    versionId: 'urn:ddk-viewer:fixture:grants:programs:v1',
    representationId: 'urn:ddk-viewer:fixture:grants:programs:v1:json',
  };
  assembly.projectExtensions = [
    {
      project: catalog.project,
      namespace: '',
      extensions: {
        [PUBLISHER_DISCOVERY]: { schemaVersion: 1, defaults, records: [{ target, terms }] },
      },
    },
  ];
  const snapshot = {
    id: 'grants',
    title: 'Grants',
    identity: { catalogSha256: 'a'.repeat(64), lockSha256: 'b'.repeat(64) },
    catalog,
    definitions: assembly.datasetDefinitions,
    capabilities: { read: false },
  } as unknown as CatalogSnapshot;
  const deps = makeDeps(snapshot);
  const browse = async (dataset?: string) => {
    const result = await callBrowse(deps, { catalogId: 'grants', ...(dataset ? { dataset } : {}) });
    return result.datasets as Record<string, unknown>[];
  };
  const list = await browse();
  assert.deepEqual(list.find((d) => d.alias === 'awards')?.terms, defaults.terms);
  assert.equal(list.find((d) => d.alias === 'awards')?.termsNote, undefined);
  assert.equal(list.find((d) => d.alias === 'programs')?.terms, undefined);
  assert.match(
    String(list.find((d) => d.alias === 'programs')?.termsNote ?? ''),
    /vary by version or file/i,
  );
  const [programs] = await browse('programs');
  assert.deepEqual(programs.terms, terms);
  assert.equal(programs.termsNote, undefined);
  assert.deepEqual(programs.publishers, defaults.publishers);
  const text = (programs.tableFacts as string[]).join('\n');
  assert.match(text, /Research only \(for the data\)/);
  assert.doesNotMatch(text, /Public domain/);
});

test('single-dataset catalog_browse scopes sibling version and representation terms without leaking blanket dataset terms', async () => {
  const catalog = JSON.parse(
    readFileSync(new URL('../../fixtures/grants/catalog.ddk.json', import.meta.url), 'utf8'),
  );
  const assembly = catalog.extensions[ASSEMBLY];
  const defaults = {
    terms: [{ label: 'Public domain', scope: 'data' }],
    publishers: [{ name: 'Records Office' }],
  };
  const versionTerms = [{ label: 'Research only', scope: 'data' }];
  const fileTerms = [{ label: 'No solicitation', scope: 'data' }];
  assembly.projectExtensions = [
    {
      project: catalog.project,
      namespace: '',
      extensions: {
        [PUBLISHER_DISCOVERY]: {
          schemaVersion: 1,
          defaults,
          records: [
            {
              target: {
                kind: 'version',
                datasetId: 'urn:ddk-viewer:fixture:grants:dataset:awards',
                versionId: 'urn:ddk-viewer:fixture:grants:awards:v2',
              },
              terms: versionTerms,
            },
            {
              target: {
                kind: 'representation',
                datasetId: 'urn:ddk-viewer:fixture:grants:dataset:awards',
                versionId: 'urn:ddk-viewer:fixture:grants:awards:v2',
                representationId: 'urn:ddk-viewer:fixture:grants:awards:v2:json',
              },
              terms: fileTerms,
            },
            {
              target: {
                kind: 'version',
                datasetId: 'urn:ddk-viewer:fixture:grants:dataset:awards',
                versionId: 'urn:ddk-viewer:fixture:grants:awards:withheld',
              },
              unknowns: [{ fact: 'terms', reason: 'Restricted edition' }],
            },
          ],
        },
      },
    },
  ];
  const snapshot = {
    id: 'grants',
    title: 'Grants',
    identity: { catalogSha256: 'a'.repeat(64), lockSha256: 'b'.repeat(64) },
    catalog,
    definitions: assembly.datasetDefinitions,
    capabilities: { read: false },
  } as unknown as CatalogSnapshot;
  const deps = makeDeps(snapshot);
  const single = await callBrowse(deps, { catalogId: 'grants', dataset: 'awards' });
  const [awards] = single.datasets as Array<Record<string, unknown>>;
  const versions = single.versions as Array<Record<string, unknown>>;
  const representations = single.representations as Array<Record<string, unknown>>;

  assert.equal(awards.terms, undefined);
  assert.match(String(awards.termsNote ?? ''), /vary by version or file/i);
  assert.match(String(awards.termsNote ?? ''), /tableFacts describes the default copy only/i);
  assert.deepEqual(awards.publishers, defaults.publishers);
  assert.deepEqual(
    versions.find((v) => v.id === 'urn:ddk-viewer:fixture:grants:awards:v2')?.terms,
    versionTerms,
  );
  assert.deepEqual(
    versions.find((v) => v.id === 'urn:ddk-viewer:fixture:grants:awards:withheld')?.terms,
    [],
  );
  assert.equal(
    versions.find((v) => v.id === 'urn:ddk-viewer:fixture:grants:awards:v1')?.terms,
    undefined,
  );
  assert.deepEqual(
    representations.find((r) => r.id === 'urn:ddk-viewer:fixture:grants:awards:v2:json')?.terms,
    fileTerms,
  );
  assert.equal(
    representations.find((r) => r.id === 'urn:ddk-viewer:fixture:grants:awards:v1:json')?.terms,
    undefined,
  );
});

test('catalog_browse exposes urn:ddk:publisher:discovery terms, cautions, publishers, and citation without fabricating missing terms', async () => {
  const { snapshot, targetAlias, plainAlias } = buildFixtureSnapshot();
  const deps = makeDeps(snapshot);

  // Single-dataset browse includes full details + citation
  const single = await callBrowse(deps, { catalogId: 'test-rights', dataset: targetAlias });
  const singleDs = (single.datasets as Array<Record<string, unknown>>)[0]!;
  /* The facts read as they do on the pages, and a blank one says that it is blank. */
  const facts = (singleDs.tableFacts as string[]).join('\n');
  assert.match(facts, /Federal Election Commission \(named as a source\)/);
  assert.match(facts, /The catalog has no entry for this/);
  assert.deepEqual(singleDs.publishers, [
    { name: 'Federal Election Commission', url: 'https://www.fec.gov/' },
  ]);
  assert.deepEqual(singleDs.terms, [
    {
      label:
        'U.S. federal government work (17 U.S.C. § 105); see statutory restrictions in cautions',
      scope: 'data',
      url: 'https://www.law.cornell.edu/uscode/text/17/105',
    },
  ]);
  assert.deepEqual(singleDs.cautions, [
    {
      summary:
        '52 U.S.C. 30111(a)(4): commercial or solicitation use of contributor information is prohibited.',
      details:
        'Candidate/committee identity metadata only; itemized contributor tables are excluded.',
    },
  ]);
  assert.deepEqual(singleDs.citation, {
    text: 'Federal Election Commission bulk release via SpicyEntities.',
    originalIdentifier: 'urn:fec:bulk:candidates',
  });

  // Multi-dataset browse keeps terms + summary cautions, omits verbose details/citation, and never fabricates terms
  /* Asked for by a word, because a catalog this large is listed by name only. */
  const datasets: Array<Record<string, unknown>> = [];
  for (const query of [targetAlias, plainAlias])
    datasets.push(
      ...((await callBrowse(deps, { catalogId: 'test-rights', query }))
        .datasets as typeof datasets),
    );
  const foundTarget = datasets.find((d) => d.alias === targetAlias)!;
  const foundPlain = datasets.find((d) => d.alias === plainAlias)!;
  assert.equal((foundTarget.terms as unknown[]).length, 1);
  assert.deepEqual(foundTarget.cautions, [
    {
      summary:
        '52 U.S.C. 30111(a)(4): commercial or solicitation use of contributor information is prohibited.',
    },
  ]);
  assert.equal(foundTarget.citation, undefined);
  assert.equal(foundPlain.terms, undefined);
  assert.equal(foundPlain.cautions, undefined);
});
