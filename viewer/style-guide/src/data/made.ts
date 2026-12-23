import type { Dataset } from './types';

/** Who made a dataset's values, in the words of the content guide. The publisher states it as the dataset's `origin`. */
export const sentences: Record<string, string> = {
  publisher: 'The original source’s own values',
  third_party: 'Values from another organization, not the original source',
  rule: 'Worked out from other data by fixed rules',
  human: 'Written or reviewed by a person',
  model: 'Some or all values come from a computer model, not the original source',
  derived: 'Worked out from other data. How isn’t stated',
};
export const unstated = 'The publisher hasn’t said who made these values';
export const evidence = 'This shows how other data was collected or matched';

type Facts = Pick<Dataset, 'origin' | 'role'>;

/** What to say, and whether it could change someone's decision. A word we don't know is never passed off as one we do. */
export function madeBy({ origin, role }: Facts): {
  says: string;
  also?: string;
  warn: boolean;
  stated: boolean;
} {
  const known =
    origin !== undefined && Object.hasOwn(sentences, origin) ? sentences[origin] : undefined;
  return {
    says:
      known ??
      (origin
        ? `The publisher describes who made these values with a word this site doesn’t know: “${origin}”`
        : unstated),
    ...(role === 'evidence' ? { also: evidence } : {}),
    warn: origin === 'model',
    stated: known !== undefined,
  };
}

/** Two words for a list or a map, and only for the kinds that a reader could mistake for something else. */
export const madeShort = ({ origin, role }: Facts) =>
  origin === 'model'
    ? 'uses a computer model'
    : role === 'evidence'
      ? 'shows how data was collected or matched'
      : undefined;
