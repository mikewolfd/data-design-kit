/** Tells a reader's browser where a question's tables are, and which of their columns the catalog shows. */
import { isObject } from '../domain/exact';
import type { CatalogSnapshot, ExactBinding } from '../domain/types';
import type { OpenTable } from '../lib/engine/sql';
import { isWithheldDataset } from '../lib/dataset-products';
import { filesOf } from '../lib/screens/open-files';
import { disclosedDatasetColumns, withheldDatasetColumns } from './read-disclosure';
import { fail } from './shared';

const mostTables = 32;

export function openTables(snapshot: CatalogSnapshot, bindings: unknown): OpenTable[] {
  if (!isObject(bindings)) fail('invalid_request', 'Name the tables the question reads.', 400);
  const wanted = Object.entries(bindings as Record<string, Partial<ExactBinding> | null>);
  if (
    !wanted.length ||
    wanted.length > mostTables ||
    wanted.some(([name]) => !/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(name))
  )
    fail('invalid_binding', `Name between 1 and ${mostTables} tables.`, 400);
  return wanted.map(([name, binding]) => {
    const { catalog } = snapshot;
    const dataset = catalog.datasets.find((item) => item.id === binding?.datasetId);
    const found = filesOf(snapshot, String(binding?.representationId));
    const version = catalog.versions.find((item) => item.id === binding?.versionId);
    if (
      !dataset ||
      isWithheldDataset(dataset) ||
      !found ||
      !version ||
      found.file.version !== version.id ||
      ![dataset.id, dataset.alias].includes(version.dataset)
    )
      fail('not_open', `The files behind ${name} can’t be opened in a browser.`, 422);
    /* Part of a group can be hidden, and a browser would read all of it, so those columns stay out. */
    const shown = disclosedDatasetColumns(snapshot, dataset!.id, true);
    const hidden = withheldDatasetColumns(snapshot, dataset!.id);
    if (!shown && hidden.size)
      fail('not_open', `The catalog hides columns of ${name} without listing the rest.`, 422);
    return {
      name,
      urls: found!.urls,
      ...(shown ? { columns: [...shown].filter((column) => !hidden.has(column)) } : {}),
      ...(found!.bytes ? { bytes: found!.bytes } : {}),
    };
  });
}
