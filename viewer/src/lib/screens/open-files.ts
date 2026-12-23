/** Which tables a browser can read for itself: whole Parquet files at public addresses. */
import type { CatalogRepresentation, CatalogSnapshot } from '../../domain/types';

/** More files than this take too many requests to be worth starting. */
const mostFiles = 250;

/** The addresses of a table's files, or nothing when a browser couldn't open every one of them. */
export function filesOf(
  snapshot: CatalogSnapshot,
  representationId: string,
): { urls: string[]; bytes?: number; file: CatalogRepresentation } | undefined {
  const file = snapshot.catalog.representations.find((item) => item.id === representationId);
  if (!file || file.availability !== 'available') return undefined;
  const version = snapshot.catalog.versions.find((item) => item.id === file.version);
  if (!version || version.referenceDisclosure === 'withheld') return undefined;
  const parts = file.members?.length
    ? file.members
    : file.location
      ? [{ path: file.location, byteSize: file.byteSize }]
      : [];
  const open = ({ path }: { path: string }) =>
    /^https:\/\/[^\s'"]+$/.test(path) &&
    (/\.parquet$/i.test(new URL(path).pathname) || /parquet/i.test(file.mediaType ?? ''));
  if (!parts.length || parts.length > mostFiles || !parts.every(open)) return undefined;
  const sizes = parts.map((part) => part.byteSize);
  const bytes = sizes.every((size) => size !== undefined)
    ? sizes.reduce((sum, size) => sum + size, 0)
    : file.byteSize;
  return { urls: parts.map((part) => part.path), file, ...(bytes ? { bytes } : {}) };
}
