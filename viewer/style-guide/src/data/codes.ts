import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Code, CodeList } from './types';

/* Build time only. The code lists Spicy Regs copied from each publisher, as its catalog holds them. */
type Written = {
  values: { value: string; label?: string }[];
  observed_off_list?: { value: string; reason?: string }[];
  unobserved?: string[];
  caveat?: string;
  checked?: boolean;
  observed_at?: string;
  source_url?: string;
  locator?: string;
};
type Held = { datasets: Record<string, { documentedValues?: Record<string, Written> }> };
type Raw = {
  extensions: Record<
    string,
    { projectExtensions: { extensions: Record<string, Held | undefined> }[] }
  >;
};

const raw = JSON.parse(
  readFileSync(join(process.cwd(), 'fixtures/applications/spicy-regs/catalog.ddk.json'), 'utf8'),
) as Raw;
const held = raw.extensions['urn:ddk:catalog:assembly']?.projectExtensions
  .map((item) => item.extensions['urn:spicy-regs:discovery'])
  .find(Boolean)?.datasets;

const day = (stamp: string) =>
  new Date(stamp).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
const code = (value: string, means?: string): Code => ({ value, ...(means ? { means } : {}) });

/** The list a publisher wrote for one column. A path with a dot is a part of the column before the dot. */
export function codesOf(dataset: string, path: string): CodeList {
  const list = held?.[dataset]?.documentedValues?.[path];
  if (!list) throw new Error(`No code list for ${path} in ${dataset}`);
  const part = path.split('.')[1]?.replaceAll('_', ' ');
  return {
    ...(part ? { part } : {}),
    only: false,
    codes: list.values.map(({ value, label }) => code(value, label)),
    ...(list.caveat ? { caution: list.caveat } : {}),
    extra: (list.observed_off_list ?? []).map(({ value, reason }) => code(value, reason)),
    unseen: list.unobserved ?? [],
    ...(list.source_url ? { from: { url: list.source_url, where: list.locator ?? '' } } : {}),
    /* A date alone is not a comparison. The publisher has to say the list was checked. */
    ...(list.checked && list.observed_at ? { compared: day(list.observed_at) } : {}),
  };
}
