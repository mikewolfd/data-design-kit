import { isObject } from '../domain/exact';
import type { CatalogSnapshot } from '../domain/types';
import type { IndexedFile, IndexedSource } from './indexed-view';
import {
  activeCatalogReleaseId,
  representationFiles,
  resolveCatalogDatasetBinding,
} from './read-binding';
import { enforceReadDisclosure } from './read-disclosure';
import { checkedReadBinding, fail, LIMITS } from './shared';

export function stale(): never {
  fail('index_stale', 'The selected files changed. This index needs to be rebuilt.', 409);
}

async function verifyLiveFile(
  url: string,
  src: Partial<IndexedFile>,
  fetchHead: typeof fetch,
  signal: AbortSignal,
) {
  const head = await fetchHead(url, {
    method: 'HEAD',
    // Cloudflare refuses 'error'. A redirect answers with its own status, which is not 200.
    redirect: 'manual',
    headers: { 'User-Agent': 'ddk-viewer/0.1' },
    signal,
  }).catch(() => undefined);
  const etag = head?.headers.get('etag');
  const size = head?.headers.get('content-length');
  if (head?.status !== 200 || !etag || !/^"[!#-\x7e]+"$/.test(etag) || !size || !/^\d+$/.test(size))
    fail('index_unavailable', 'Could not verify the source files. Try again shortly.', 503);
  if (etag !== src.etag || size !== String(src.byteSize)) stale();
}

// An ordinal is meaningful only in the selected catalog's exact member order.
export async function checkSource(
  snapshot: CatalogSnapshot,
  alias: string,
  source: IndexedSource,
  digest: string | string[],
  columns: string[],
  signal: AbortSignal,
  fetchHead: typeof fetch = fetch,
) {
  const releaseId = activeCatalogReleaseId(snapshot);
  if (
    !releaseId ||
    snapshot.mode !== 'application' ||
    !snapshot.capabilities.read ||
    source?.catalogSha256 !== snapshot.identity.catalogSha256
  )
    stale();
  const binding = resolveCatalogDatasetBinding(snapshot, { datasetRef: alias, releaseId });
  if (
    Object.entries(binding).some(([k, v]) => source.binding?.[k as keyof typeof binding] !== v) ||
    checkedReadBinding(snapshot, binding).refusal
  )
    stale();
  const { datasetId, representationId, versionId } = binding;
  const supported = snapshot.capabilities.readDatasetIds;
  if (supported && !supported.includes(datasetId)) stale();
  if (
    !columns.length ||
    enforceReadDisclosure(snapshot, datasetId, columns, [], undefined).emptyRefusal
  )
    fail('disclosure_refused', 'An indexed field is withheld.', 403);
  const rep = snapshot.catalog.representations.find((r) => r.id === representationId);
  const ref: unknown = snapshot.catalog.versions.find((v) => v.id === versionId)?.reference?.value;
  if (!rep?.location || !isObject(ref) || ref.location !== rep.location) stale();
  const live = ref.sourceMode === 'live_external';
  if (live !== (rep.sourceMode === 'live_external')) stale();
  const split = !!rep.members?.length;
  if (split !== Array.isArray(source.members) || split !== Array.isArray(digest)) stale();
  const members = representationFiles(snapshot, rep);
  const files = source.members ?? [source];
  const hashes = Array.isArray(digest) ? digest : [digest];
  if (members.length !== files.length || hashes.length !== files.length) stale();
  for (const [i, member] of members.entries()) {
    const part = files[i];
    if (member.path !== part.location || !/^[0-9a-f]{64}$/.test(hashes[i])) stale();
    if (!live && (member.sha256 !== hashes[i] || part.sha256 !== hashes[i])) stale();
    for (const col of columns) {
      if (part.partitionValues?.[col] !== member.partitionValues?.[col]) stale();
    }
  }
  if (live) {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(LIMITS.deadlineMs)]);
    for (let i = 0; i < members.length; i += 4)
      await Promise.all(
        members
          .slice(i, i + 4)
          .map((m, j) => verifyLiveFile(m.path, files[i + j], fetchHead, bounded)),
      );
  }
  return binding;
}
