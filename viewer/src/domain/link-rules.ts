/** How a link compares two keys that are not written the same way, or a key that sits in a list. */
import { exactObjectField, isObject } from './exact';
import type { ExactObject, FieldPath } from './types';

type KeyFilter = { op: 'gte' | 'lt' | 'zip5'; value: unknown };
type LinkRule = {
  /** What has to agree, to follow “Matched by”. */
  words: string;
  /** The filters that find the same key at the other end. Nothing when the value holds no such key. */
  filters: (value: string) => KeyFilter[] | undefined;
};

/** The first five digits of a ZIP Code, with or without its last four. A six-digit code of another country is not one. */
export const zipFive = (value: unknown): string | undefined =>
  typeof value === 'string' ? /^([0-9]{5})(?:-?[0-9]{4})?$/.exec(value)?.[1] : undefined;

/** The rules of DDK-CATALOG-004 that this viewer can run. Each treats both ends alike, so a link reads the same both ways. */
const linkRules = new Map<string, LinkRule>([
  [
    'urn:ddk:rule:zip-first-five@1.0.0',
    {
      words: 'the first five digits of the ZIP Code',
      filters(value) {
        const zip = zipFive(value);
        /*
         * Every text that starts with these digits sorts from them up to the next last character, so only that part
         * of a sorted file is read. The last filter leaves out a longer code there that isn't a ZIP Code.
         */
        const next = zip && zip.slice(0, 4) + String.fromCharCode(zip.charCodeAt(4) + 1);
        return zip
          ? [
              { op: 'gte', value: zip },
              { op: 'lt', value: next },
              { op: 'zip5', value: zip },
            ]
          : undefined;
      },
    },
  ],
]);

export const linkRule = (rule?: { id: string; version: string }): LinkRule | undefined =>
  rule && linkRules.get(`${rule.id}@${rule.version}`);

/** A key that sits in a list: the column of the list, and the field of each group where the list holds groups. */
type ListKey = { column: string; field?: string };

export function listKey(paths: FieldPath[]): ListKey | undefined {
  const [list, each, inside, ...deeper] = paths[0] ?? [];
  if (paths.length !== 1 || deeper.length || !list || !('field' in list)) return undefined;
  if (!each || !('each' in each) || (inside && !('field' in inside))) return undefined;
  return { column: list.field, ...(inside ? { field: inside.field } : {}) };
}

/** The different keys a row's list holds, or nothing when the value is not a list. */
export function listedKeys(value: unknown, { field }: ListKey): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const keys = field
    ? value.map((item) => (isObject(item) ? exactObjectField(item as ExactObject, field) : null))
    : value;
  const filled = keys.filter((key) => key !== null && key !== undefined);
  return [...new Map(filled.map((key) => [JSON.stringify(key), key])).values()];
}
