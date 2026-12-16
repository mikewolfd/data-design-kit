import { createHash } from 'node:crypto';
import {
  CloudflareEdgeCatalogService,
  CloudflareR2ObjectStore,
} from '../../src/server/cloudflare-platform';
import { recordRoutes } from '../../src/server/record-links';
import assert from 'node:assert/strict';
import test from 'node:test';
import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import { federationForList, federationForSnapshot, viewerLinks } from '../../deployments/spicygov';
import type { CatalogSnapshot } from '../../src/domain/types';

test('the deployment advertises its public federation and checks loaded locks', () => {
  const entries = Object.entries(profile.catalogs).map(([id, member]) => ({
    id,
    catalogId: member.id,
    audience: 'public' as const,
  }));
  assert.equal(federationForList(entries)?.url, profile.id + 'current.json');
  assert.equal(federationForList(entries.slice(1)), undefined);
  assert.equal(federationForList(entries.map((c) => ({ ...c, audience: 'local' }))), undefined);
  for (const [id, member] of Object.entries(profile.catalogs)) {
    const snapshot = {
      id,
      catalog: { id: member.id, audience: 'public' },
      identity: { lockSha256: member.lockSha256 },
      audience: 'public',
    } as CatalogSnapshot;
    assert.equal(federationForSnapshot(snapshot)?.url, profile.id + 'current.json');
    snapshot.identity.lockSha256 = '0'.repeat(64);
    assert.equal(federationForSnapshot(snapshot), undefined);
  }
  for (const link of profile.relationships) {
    const mapped = viewerLinks.find(({ id }) => id === link.id)!;
    for (const side of ['source', 'target'] as const) {
      assert.equal(mapped[side].pin.registration, link[side].catalog);
      assert.deepEqual(
        mapped[side].paths,
        link[side].fields.map((field) => [{ field }]),
      );
      assert.deepEqual(mapped[side].when, 'when' in link[side] ? link[side].when : undefined);
    }
  }
});

function remoteFederation() {
  const files = new Map<string, string>();
  const configs = Object.entries(profile.catalogs).map(([id, member]) => ({
    id,
    prefix: '',
    publicBaseUrl: new URL(member.current).origin,
    pointerKey: new URL(member.current).pathname.slice(1),
  }));
  const fetcher: typeof fetch = async (url) => {
    const text = files.get(String(url));
    assert.ok(text, 'Unregistered request or mutable member pointer ' + url);
    return new Response(text);
  };
  function store(doc: unknown, location: (hash: string) => string) {
    const text = JSON.stringify(doc);
    const sha256 = createHash('sha256').update(text).digest('hex');
    const url = location(sha256);
    files.set(url, text);
    return { url, sha256, size: Buffer.byteLength(text) };
  }
  const iri = 'urn:reviewed:agency';
  function release(revision: number, invalid?: 'origin' | 'graph') {
    const catalogs: Record<string, any> = {};
    const nodes = [];
    for (const [name, spec] of Object.entries(profile.catalogs)) {
      const releaseId = 'urn:release:' + (name === 'spicygov' ? revision : 1);
      const prefix = new URL(
        'releases/' + createHash('sha256').update(releaseId).digest('hex') + '/catalog/',
        spec.current,
      ).href;
      const alias = name === 'spicygov' ? 'totals' : 'agency';
      const catalog = store(
        {
          id: spec.id,
          audience: 'public',
          project: { id: name },
          releases: [{ id: releaseId, membership: 'complete' }],
          datasets: [{ alias, id: 'urn:' + alias }],
          imports: {
            gov: {
              id: profile.catalogs.spicygov.id,
              audience: 'public',
              lockSha256: '0'.repeat(64),
            },
          },
          relationships:
            name === 'refspec'
              ? [
                  {
                    id: iri,
                    match: 'equal',
                    nulls: 'skip',
                    scope: 'version_pair',
                    source: { dataset: 'agency', paths: [[{ field: 'code' }]] },
                    target: { catalog: 'gov', dataset: 'totals', paths: [[{ field: 'key' }]] },
                  },
                ]
              : [],
        },
        () => prefix + 'catalog.ddk.json',
      );
      const report = store({ decision: 'passed' }, () => prefix + 'catalog.report.json');
      const lock = store(
        {
          extensions: {
            'urn:ddk:catalog:output-set': [
              { path: 'catalog.ddk.json', sha256: catalog.sha256 },
              { path: 'catalog.report.json', sha256: report.sha256 },
            ],
          },
        },
        () => prefix + 'catalog.lock.json',
      );
      catalogs[name] = {
        id: spec.id,
        current: spec.current,
        url: catalog.url,
        lockUrl: lock.url,
        releaseId,
        lockSha256: lock.sha256,
        catalogSha256: catalog.sha256,
      };
      nodes.push({ catalogId: name, catalogSha256: catalog.sha256, alias, binding: { releaseId } });
    }
    if (invalid === 'origin') catalogs.spicygov.url = 'https://other.example/catalog.ddk.json';
    const graph = store(
      {
        schema_version: 'ddk-record-graph-v1',
        nodes,
        edges: [
          {
            id: iri,
            origin: 'federation',
            nulls: 'skip',
            source: { node: nodes.findIndex((n) => n.catalogId === 'refspec'), fields: ['code'] },
            target: {
              node: nodes.findIndex((n) => n.catalogId === 'spicygov'),
              fields: ['key'],
              when: { field: 'kind', equals: 'agency' },
              select: ['title'],
            },
          },
        ],
      },
      (hash) => profile.id + 'objects/' + hash + '/record-graph.json',
    );
    if (invalid === 'graph') files.set(graph.url, '{}');
    const federation = store(
      { schema_version: 'ddk-federation-v1', '@id': profile.id, catalogs, graph },
      (hash) => profile.id + 'releases/' + hash + '/federation.json',
    );
    store(
      {
        schema_version: 'ddk-federation-pointer-v1',
        id: profile.id,
        release_id: federation.sha256,
        federation,
      },
      () => profile.id + 'current.json',
    );
  }
  const service = new CloudflareEdgeCatalogService(
    new CloudflareR2ObjectStore({ fetchImpl: fetcher }),
    configs,
    'public',
    true,
    fetcher,
  );
  return { service, release, iri };
}

test('requests share one federation while a peer rolls and a reviewed link works in both directions', async () => {
  const { service, release, iri } = remoteFederation();
  release(1);
  const first = await service.forRequest();
  const original = await first.snapshot('refspec');
  release(2);
  const second = await service.forRequest();
  const ref = await second.snapshot('refspec');
  const gov = await second.snapshot('spicygov');
  assert.equal(original.identity.lockSha256, ref.identity.lockSha256);
  assert.notEqual((await first.snapshot('spicygov')).identity.lockSha256, gov.identity.lockSha256);
  assert.equal(federationForSnapshot(gov)?.url, profile.id + 'current.json');
  for (const [current, alias, peer, direction] of [
    [ref, 'agency', gov, 'forward'],
    [gov, 'totals', ref, 'reverse'],
  ] as const) {
    const { routes } = await recordRoutes(second, current, alias, {
      relationshipId: iri,
      direction,
    });
    assert.equal(routes.length, 1);
    assert.equal(routes[0].target.identity.lockSha256, peer.identity.lockSha256);
    const endpoint = direction === 'forward' ? routes[0].to : routes[0].from;
    assert.equal(JSON.stringify(endpoint.when), '{"field":"kind","equals":"agency"}');
    assert.deepEqual(endpoint.select, ['title']);
  }
  release(3, 'graph');
  assert.equal(await service.forRequest(), second);
});

test('an unverified graph or relocated catalog cannot seed a new viewer', async () => {
  const { service, release } = remoteFederation();
  for (const fault of ['origin', 'graph'] as const) {
    release(1, fault);
    await assert.rejects(service.forRequest(), /federation failed verification/);
  }
});
