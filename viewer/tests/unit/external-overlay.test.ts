import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDisjointOverlaySql,
  classifyShards,
  ExternalOverlayError,
  validateExternalObservedDescriptor,
  verifyUpstreamPrecondition,
  type RemoteOverlayShard,
} from '../../src/server/external-overlay';

describe('external-overlay server module (ADR-016)', () => {
  it('validates conforming external-observed descriptors', () => {
    const raw = {
      role: 'external-observed',
      name: 'comments',
      source: 's3://spicyregs-data/comments.parquet',
      footerSha256: 'a'.repeat(64),
      statSig: '1048576:1700000000000',
      etag: '"test-etag-123"',
      partitionBounds: {
        agency_code: { min: 'USCG', max: 'USCG' },
      },
      columns: [
        { name: 'id', type: 'Utf8' },
        { name: 'comment_text', type: 'Utf8' },
      ],
      indexing: {
        serenedb: {
          using: 'inverted',
          fields: ['comment_text'],
          include: ['id'],
        },
      },
    };

    const validated = validateExternalObservedDescriptor(raw);
    assert.equal(validated.role, 'external-observed');
    assert.equal(validated.name, 'comments');
    assert.equal(validated.footerSha256, 'a'.repeat(64));
    assert.equal(validated.indexing.serenedb.using, 'inverted');
  });

  it('rejects invalid descriptors with typed errors', () => {
    assert.throws(() => validateExternalObservedDescriptor(null), ExternalOverlayError);
    assert.throws(
      () => validateExternalObservedDescriptor({ role: 'internal' }),
      /invalid_role/,
    );
    assert.throws(
      () =>
        validateExternalObservedDescriptor({
          role: 'external-observed',
          name: 'test',
          source: 's3://test',
          footerSha256: 'short',
          statSig: 'sig',
        }),
      /invalid_footer_sha/,
    );
  });

  it('classifies remote shards into disjoint vs overlap', () => {
    const remoteShards: RemoteOverlayShard[] = [
      {
        id: 'shard-uscg',
        table: 'remote_uscg',
        partitionBounds: { agency_code: { min: 'USCG', max: 'USCG' } },
      },
      {
        id: 'shard-acf',
        table: 'remote_acf',
        partitionBounds: { agency_code: { min: 'ACF', max: 'ACF' } },
      },
    ];

    const localPartitions = {
      agency_code: new Set(['ACF']),
    };

    const { disjoint, overlap } = classifyShards(remoteShards, localPartitions);
    assert.equal(disjoint.length, 1);
    assert.equal(disjoint[0].id, 'shard-uscg');
    assert.equal(overlap.length, 1);
    assert.equal(overlap[0].id, 'shard-acf');

    // Multi-value numeric range: min: "2", max: "10"
    const numShard: RemoteOverlayShard = {
      id: 'shard-range',
      table: 'remote_num',
      partitionBounds: { part_id: { min: '2', max: '10' } },
    };

    // 1. Local partition values "9" and "11" -> "9" is within [2, 10] -> OVERLAP
    const res1 = classifyShards([numShard], { part_id: new Set(['9', '11']) });
    assert.equal(res1.disjoint.length, 0);
    assert.equal(res1.overlap.length, 1);

    // 2. Local partition values "11" and "12" -> none within [2, 10] -> DISJOINT
    const res2 = classifyShards([numShard], { part_id: new Set(['11', '12']) });
    assert.equal(res2.disjoint.length, 1);
    assert.equal(res2.overlap.length, 0);

    // 3. Empty local partition values -> cannot establish disjointness -> OVERLAP
    const resEmpty = classifyShards([numShard], { part_id: new Set() });
    assert.equal(resEmpty.disjoint.length, 0);
    assert.equal(resEmpty.overlap.length, 1);
  });

  it('builds disjoint overlay SQL query with aliases and tombstones', () => {
    const remoteShards: RemoteOverlayShard[] = [
      {
        id: 'shard-uscg',
        table: 'raw_uscg',
        partitionBounds: {},
        disjoint: true,
      },
      {
        id: 'shard-acf',
        table: 'raw_acf',
        partitionBounds: {},
        disjoint: false,
      },
    ];

    const sql = buildDisjointOverlaySql({
      tableName: 'comments',
      localActiveTable: 'local_active',
      remoteShards,
      columns: ['id', 'agency_code', 'comment_text'],
      columnAliases: { comment_text: 'comment', id: 'comment_id' },
      tombstoneCol: 'is_tombstone',
      keyColumn: 'id',
    });

    assert.ok(sql.includes('WHERE NOT is_tombstone'));
    assert.ok(sql.includes('comment AS comment_text'));
    assert.ok(sql.includes('comment_id AS id'));
    assert.ok(sql.includes('LEFT ANTI JOIN'));
    assert.ok(sql.includes('UNION ALL'));
  });

  it('detects upstream mutation on ETag mismatch with HTTP 412', () => {
    const match = verifyUpstreamPrecondition('"etag-123"', '"etag-123"');
    assert.equal(match.ok, true);

    const mismatch = verifyUpstreamPrecondition('"etag-123"', '"etag-456"');
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) {
      assert.equal(mismatch.code, 'upstream_mutated');
      assert.equal(mismatch.statusCode, 412);
    }
  });
});
