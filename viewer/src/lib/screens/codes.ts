/** What the values in a column stand for, where the publisher wrote it down. */
import type { CatalogField } from '../../domain/types';
import { exactStringify } from '../../domain/exact';
import type { PublisherDatasetMetadata } from '../../features/publisher-metadata/legacy-extensions';
import { objectOf, safeLink } from '../display';
import { columnWords, dayWords } from './names';

export type Code = { value: string; means?: string };
export type CodeList = {
  /** The name inside a list or group, when the values belong to a part of the column. */
  part?: string;
  /** The definition allows only these. A list copied from a source can be incomplete. */
  only: boolean;
  codes: Code[];
  caution?: string;
  /** Values that turned up in the data but not in the list, each with the publisher's reason. */
  extra: Code[];
  /** Values in the list that the publisher never found in the data. */
  unseen: string[];
  from?: { url: string; where: string };
  /** The day the publisher compared the list with the data. Without one, nobody says it was compared. */
  compared?: string;
};

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;
const valueOf = (value: unknown): string =>
  typeof value === 'string' ? value : exactStringify(value, 0);

function allowed(field: CatalogField, part?: string): CodeList[] {
  const codes = (Array.isArray(field.enum) ? field.enum : []).flatMap((entry: unknown): Code[] => {
    const said = objectOf(entry);
    if (!Object.hasOwn(said, 'value')) return [];
    const means = [textOf(said.label), textOf(said.description)].filter(Boolean).join('. ');
    return [{ value: valueOf(said.value), ...(means ? { means } : {}) }];
  });
  return [
    ...(codes.length
      ? [{ ...(part ? { part } : {}), only: true, codes, extra: [], unseen: [] }]
      : []),
    ...(field.items ? allowed(field.items, part) : []),
    ...(field.properties ?? []).flatMap((child) =>
      allowed(child, child.businessName?.trim() || columnWords(child.name)),
    ),
  ];
}

/** The lists for each top-level column, by the name it is stored under. */
export function codesOf(
  fields: CatalogField[] | undefined,
  documented: PublisherDatasetMetadata['documentedValues'] = [],
): Map<string, CodeList[]> {
  const lists = new Map((fields ?? []).map((field) => [field.name, allowed(field)]));
  for (const item of documented) {
    const names = item.path.flatMap((step) => ('field' in step ? [step.field] : []));
    const url = safeLink(item.sourceUrl);
    lists.get(names[0] ?? '')?.push({
      ...(names.length > 1 ? { part: columnWords(names.at(-1)!) } : {}),
      only: false,
      codes: item.values.map(({ value, label }) => ({ value, ...(label ? { means: label } : {}) })),
      ...(item.caveat ? { caution: item.caveat } : {}),
      extra: (item.observedOffList ?? []).map(({ value, reason }) => ({ value, means: reason })),
      unseen: item.unobserved ?? [],
      ...(url ? { from: { url, where: item.locator } } : {}),
      ...(item.checked
        ? { compared: item.observedAt ? dayWords(item.observedAt) : 'a day it does not name' }
        : {}),
    });
  }
  return new Map([...lists].filter(([, found]) => found.length));
}
