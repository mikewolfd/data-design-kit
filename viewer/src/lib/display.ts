import type {
  CatalogSnapshot,
  CatalogDataset,
  CatalogVersion,
  FieldPath,
  ExactValue,
} from '../domain/types';
import { formatExactValue } from '../domain/exact';
import { getSnapshotIndex } from './snapshot-index';

export const textValue = (value: unknown): string => {
  if (value === undefined) return 'Not recorded';
  if (value === null) return 'null';
  if (typeof value === 'object') return formatExactValue(value);
  return String(value);
};
export const shortId = (id: string = '') => id.split(/[:/#]/).filter(Boolean).slice(-1)[0] || id;
export const words = (s: string = '') => s.replaceAll('_', ' ').replaceAll('-', ' ');
export const pathLabel = (path: FieldPath) =>
  path.map((p) => ('field' in p ? `[${JSON.stringify(p.field)}]` : '[each]')).join('');
export const titleOf = (dataset: CatalogDataset) => {
  const supplied = dataset.title || dataset.alias;
  // Formatting only: do not infer a subject, preferred variant, or missing definition.
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(supplied)) {
    const label = supplied.replaceAll('_', ' ');
    return label[0].toUpperCase() + label.slice(1);
  }
  if (dataset.title && dataset.title.trim().length > 80) {
    const trimmed = dataset.title.trim();
    const clause = trimmed.split(/[:—–]/)[0]?.trim() ?? '';
    if (clause.length >= 3 && clause.length <= 64) {
      return clause;
    }
    const fallback = words(dataset.alias).trim();
    return fallback
      ? fallback[0].toUpperCase() + fallback.slice(1)
      : `${trimmed.slice(0, 64).trimEnd()}…`;
  }
  return dataset.title || words(dataset.alias);
};
export const versionsOf = (snapshot: CatalogSnapshot, dataset: CatalogDataset) =>
  [...getSnapshotIndex(snapshot).versionsForDataset(dataset)];
export function selectedVersion(
  snapshot: CatalogSnapshot,
  dataset: CatalogDataset,
): CatalogVersion | undefined {
  return getSnapshotIndex(snapshot).selectedVersionForDataset(dataset);
}
export function releaseFor(snapshot: CatalogSnapshot, versionId?: string) {
  if (!versionId) return undefined;
  const releases = getSnapshotIndex(snapshot).releasesByVersion.get(versionId) ?? [];
  return releases.length === 1 && releases[0].membership === 'complete' ? releases[0] : undefined;
}
export function objectOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function safeLink(value: string): string | undefined {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}
export function downloadJson(name: string, data: unknown) {
  const bytes = JSON.stringify(data, null, 2);
  if (new TextEncoder().encode(bytes).length > 1024 * 1024)
    throw new Error('This page is too large to download here. The download limit is 1 MiB.');
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function jsonInput(value: string, kind = 'string'): ExactValue {
  if (kind === 'string') return value;
  if (kind === 'number' || kind === 'integer') {
    if (
      !(kind === 'integer' ? /^-?(0|[1-9]\d*)$/ : /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/).test(
        value,
      )
    )
      throw new Error(`Enter a valid ${kind}.`);
    return { $number: value };
  }
  if (kind === 'boolean') {
    if (!['true', 'false'].includes(value)) throw new Error('Enter true or false.');
    return value === 'true';
  }
  if (kind === 'null') return null;
  throw new Error(`This portal does not support entering values of type ${kind}.`);
}
