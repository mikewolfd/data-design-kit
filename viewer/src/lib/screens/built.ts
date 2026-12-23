/** Which datasets a catalog says each one was made from. Every page and text asks here, so they can't disagree. */
import type { CatalogSnapshot } from '../../domain/types';
import { objectOf } from '../display';

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** The steps a publisher writes down between its own datasets, when it keeps no build records. */
function statedSteps(snapshot: CatalogSnapshot): { from: string; to: string }[] {
  const projects = objectOf(
    snapshot.catalog.extensions?.['urn:ddk:catalog:assembly'],
  ).projectExtensions;
  return (Array.isArray(projects) ? projects : []).flatMap((item) => {
    const project = objectOf(item);
    const steps = objectOf(project.extensions)['urn:ddk:lineage:derivations'];
    /* An imported project's datasets go by its name here, then their own. */
    const inside = text(project.namespace) ? `${text(project.namespace)}/` : '';
    return (Array.isArray(steps) ? steps : []).flatMap((step) => {
      const { upstream, downstream } = objectOf(step);
      return text(upstream) && text(downstream)
        ? [{ from: `${inside}${text(upstream)}`, to: `${inside}${text(downstream)}` }]
        : [];
    });
  });
}

/** Aliases of the inputs, by the alias of what was made. `aliases` names the datasets that may be shown. */
export function builtFromOf(
  snapshot: CatalogSnapshot,
  aliases: ReadonlyMap<string, string>,
): Map<string, Set<string>> {
  const lists = new Map<string, Set<string>>();
  const add = (output: string, input: string) => {
    const to = aliases.get(output);
    const from = aliases.get(input);
    if (!to || !from || to === from) return;
    lists.set(to, (lists.get(to) ?? new Set<string>()).add(from));
  };
  for (const { inputs, outputs } of snapshot.catalog.productions ?? [])
    for (const output of outputs) for (const input of inputs) add(output, input);
  for (const { from, to } of statedSteps(snapshot)) add(to, from);
  return lists;
}
