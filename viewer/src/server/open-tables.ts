/** Tells a reader's browser where a question's tables are, and which of their columns the catalog shows. */
import { exactEqual, isObject } from '../domain/exact';
import type { CatalogField, CatalogSnapshot, ExactBinding, FieldPath } from '../domain/types';
import { partName, type OpenTable } from '../lib/engine/sql';
import { isWithheldDataset } from '../lib/dataset-products';
import { filesOf } from '../lib/screens/open-files';
import { isLoopbackHost, isPrivateHost, plainHost } from './public-host';
import {
  definedColumnKind,
  disclosedDatasetColumns,
  disclosedDatasetFieldPaths,
  withheldDatasetColumns,
} from './read-disclosure';
import { fail } from './shared';

const mostTables = 32;
/** The query server fetches these itself, so an address inside a private network is refused here. */
const isPublic = (url: string) => {
  const host = plainHost(new URL(url));
  return !isLoopbackHost(host) && !isPrivateHost(host);
};

/** Whether a part holds more than one plain value and the catalog shows nothing under it. */
function partsHidden(path: FieldPath, paths: FieldPath[], fields?: CatalogField[]): boolean {
  let field: CatalogField | undefined = { name: '', properties: fields ?? [] };
  for (const step of path)
    field =
      'field' in step ? field?.properties?.find(({ name }) => name === step.field) : field?.items;
  return (
    definedColumnKind(field) !== 'scalar' &&
    !paths.some(
      (other) =>
        other.length > path.length && path.every((step, at) => exactEqual(step, other[at]!)),
    )
  );
}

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
      !found.urls.every(isPublic) ||
      !version ||
      found.file.version !== version.id ||
      ![dataset.id, dataset.alias].includes(version.dataset)
    )
      fail('not_open', `The files behind ${name} can’t be opened in a browser.`, 422);
    const shown = disclosedDatasetColumns(snapshot, dataset!.id, true);
    const hidden = withheldDatasetColumns(snapshot, dataset!.id);
    if (!shown && hidden.size)
      fail('not_open', `The catalog hides columns of ${name} without listing the rest.`, 422);
    /* Part of a group can be hidden. The engine sees what the file holds, so it checks these before it shows them. */
    const inside: Record<string, string[]> = {};
    const paths = (shown && disclosedDatasetFieldPaths(snapshot, dataset!.id)) || [];
    const fields = snapshot.definitions?.[dataset!.alias]?.properties;
    for (const path of paths) {
      const [first, ...rest] = path;
      if (!first || !('field' in first) || shown!.has(first.field) || hidden.has(first.field))
        continue;
      inside[first.field] ??= [];
      if (rest.length && !partsHidden(path, paths, fields))
        inside[first.field]!.push(
          partName(rest.map((step) => ('field' in step ? step.field : true))),
        );
    }
    return {
      name,
      urls: found!.urls,
      ...(shown ? { columns: [...shown].filter((column) => !hidden.has(column)) } : {}),
      ...(Object.keys(inside).length ? { inside } : {}),
      ...(found!.bytes ? { bytes: found!.bytes } : {}),
    };
  });
}
