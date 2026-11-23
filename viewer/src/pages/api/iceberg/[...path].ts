import type { APIRoute } from 'astro';
import type { CatalogIcebergSnapshotPin } from '../../../domain/types';
import { resolveRequestContainer } from '../../../server/container';
import { json, withApi } from '../../../server/http';
import { fail } from '../../../server/shared';

function tableIdentifierOf(pin: CatalogIcebergSnapshotPin, index: number): string {
  if (pin.tableName?.trim()) return pin.tableName.trim();
  const match = /\/([^/]+)\/metadata\/[^/]+$/.exec(pin.metadataLocation);
  return match?.[1] ?? `table_${index + 1}`;
}

export const GET: APIRoute = ({ params, locals }) =>
  withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    const segments = (params.path ?? '')
      .split('/')
      .map((s) => decodeURIComponent(s.trim()))
      .filter(Boolean);

    if (segments.length === 2 && segments[0] === 'v1' && segments[1] === 'config') {
      return json({
        defaults: { 'read-only': 'true' },
        overrides: {},
      });
    }

    if (segments.length === 2 && segments[0] === 'v1' && segments[1] === 'namespaces') {
      const listed = await catalogService.list();
      return json({
        namespaces: (listed.catalogs ?? []).map((c: any) => [String(c.id)]),
      });
    }

    if (segments.length === 3 && segments[0] === 'v1' && segments[1] === 'namespaces') {
      const namespace = segments[2]!;
      const snapshot = await catalogService.snapshot(namespace);
      return json({
        namespace: [snapshot.id],
        properties: {
          catalogId: snapshot.catalog.id,
          catalogSha256: snapshot.identity.catalogSha256,
          lockSha256: snapshot.identity.lockSha256,
          audience: snapshot.audience,
        },
      });
    }

    if (
      segments.length === 4 &&
      segments[0] === 'v1' &&
      segments[1] === 'namespaces' &&
      segments[3] === 'tables'
    ) {
      const namespace = segments[2]!;
      const snapshot = await catalogService.snapshot(namespace);
      const pins = snapshot.lock.icebergSnapshots ?? [];
      return json({
        identifiers: pins.map((pin, idx) => ({
          namespace: [snapshot.id],
          name: tableIdentifierOf(pin, idx),
        })),
      });
    }

    if (
      segments.length === 5 &&
      segments[0] === 'v1' &&
      segments[1] === 'namespaces' &&
      segments[3] === 'tables'
    ) {
      const namespace = segments[2]!;
      const tableName = segments[4]!;
      const snapshot = await catalogService.snapshot(namespace);
      const pins = snapshot.lock.icebergSnapshots ?? [];
      const found = pins.find((pin, idx) => tableIdentifierOf(pin, idx) === tableName);
      if (!found) {
        fail(
          'iceberg_table_not_found',
          `Iceberg table '${tableName}' is not pinned in catalog '${namespace}'.`,
          404,
        );
      }
      const tableLocation = found.metadataLocation.replace(/\/metadata\/[^/]+$/, '');
      return json({
        'metadata-location': found.metadataLocation,
        metadata: {
          'format-version': 2,
          ...(found.tableUuid ? { 'table-uuid': found.tableUuid } : {}),
          location: tableLocation,
          'current-snapshot-id': found.snapshotId,
          'current-schema-id': found.schemaId,
          snapshots: [
            {
              'snapshot-id': found.snapshotId,
              'schema-id': found.schemaId,
              'manifest-list': found.manifestList,
            },
          ],
          properties: {
            'ddk.catalogId': snapshot.catalog.id,
            'ddk.lockSha256': snapshot.identity.lockSha256,
            'ddk.metadataSha256': found.metadataSha256,
            ...(found.remoteKey ? { 'ddk.remoteKey': found.remoteKey } : {}),
          },
        },
        config: { 'read-only': 'true' },
      });
    }

    fail('iceberg_route_not_found', 'Unsupported Iceberg REST v1 endpoint.', 404);
  });
