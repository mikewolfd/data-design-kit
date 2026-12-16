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
      assert.deepEqual(mapped[side].paths, link[side].fields.map((field) => [{ field }]));
      assert.deepEqual(mapped[side].when, 'when' in link[side] ? link[side].when : undefined);
    }
  }
});
