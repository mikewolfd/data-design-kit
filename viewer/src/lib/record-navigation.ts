import { exactObjectField } from '../domain/exact';
import { matchesWhenDiscriminator, whenClauses, type IndexPage } from '../domain/row-actions';
import type { ExactBinding, ExactObject, RecordLink } from '../domain/types';
import { request } from './client';

export type RecordPage = {
  catalogId: string;
  catalogSha256: string;
  title: string;
  binding: ExactBinding;
  records: ExactObject[];
  index: number;
  more?: boolean;
  indexed?: IndexPage & { link: RecordLink; origin: RecordPage };
};

export type Lookup = {
  status: string;
  records: ExactObject[];
  refusalReason?: string;
  cursor?: unknown;
  indexPage?: IndexPage;
};

export function available(row: ExactObject, link: RecordLink) {
  return (
    matchesWhenDiscriminator(row, link.when) &&
    link.sourceFields.every((field) => exactObjectField(row, field) !== undefined)
  );
}

// Transport only the declared join key and discriminator, preserving exact
// numbers. A page may have been opened by a read that also had filters or sort.
export function linkKey(row: ExactObject, link: RecordLink) {
  const keys = [...link.sourceFields, ...whenClauses(link.when).map((c) => c.field)];
  return Object.fromEntries(keys.map((key) => [key, exactObjectField(row, key)]));
}

export async function lookup(
  source: RecordPage,
  link: RecordLink,
  signal: AbortSignal,
  indexPage?: Pick<IndexPage, 'offset' | 'token'>,
): Promise<RecordPage | undefined> {
  const { catalogId, catalogSha256, binding, records, index } = source;
  const { datasetId, versionId, representationId, releaseId } = binding;
  const { direction, targetCatalogId, targetCatalogSha256, relationshipId } = link;
  const row = linkKey(records[index]!, link);
  const result = await request<Lookup>('/api/relationships', signal, {
    catalogId,
    catalogSha256,
    binding: { datasetId, versionId, representationId, releaseId },
    direction,
    targetCatalogId,
    targetCatalogSha256,
    relationshipId,
    row,
    indexPage,
  });
  if (result.status === 'missing') return;
  if (!['singular', 'multiple'].includes(result.status) || !result.records?.length)
    throw new Error(result.refusalReason ?? 'The viewer could not verify a match.');
  return {
    catalogId: targetCatalogId,
    catalogSha256: targetCatalogSha256,
    binding: link.binding,
    title: link.catalogTitle + ' · ' + link.datasetTitle,
    records: result.records,
    index: 0,
    more: result.cursor !== undefined,
    ...(result.indexPage && {
      indexed: {
        ...result.indexPage,
        link,
        origin: {
          catalogId,
          catalogSha256,
          title: source.title,
          binding,
          records: [row],
          index: 0,
        },
      },
    }),
  };
}
