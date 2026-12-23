import { readFileSync } from 'node:fs';
import { join as path } from 'node:path';
import { liveDatasets, liveFiles, liveJoins } from './live';
import type { CatalogFile, Column, Dataset, Join } from './types';
import { columnWords, firstSentence, looksLikeName, splitTitle } from './words';

/* Build time only. Reads the catalog captures already held as viewer fixtures; nothing here invents metadata. */
const fixtures = path(process.cwd(), 'fixtures/applications');
/* eslint-disable @typescript-eslint/no-explicit-any */
const read = (name: string): any => JSON.parse(readFileSync(path(fixtures, name, 'catalog.ddk.json'), 'utf8'));
const assembly = 'urn:ddk:catalog:assembly';

const dotted = (paths: any[]) =>
  paths.map((steps: any[]) => steps.map((step) => step.field).filter(Boolean).join('.'));

type Source = { name: string; prefix: string; publisher: string; keep?: (alias: string) => boolean; publisherOf?: (alias: string) => string };

/** A missing title falls back to the product it is the only part of, then to its own name in words. */
function titleOf(item: any, products: any[]) {
  const given = item.title ?? item.alias;
  if (!looksLikeName(given)) return splitTitle(given);
  const alone = products.find((product) => product.name && product.ports.length === 1 && product.ports[0].dataset === item.alias);
  return { title: alone ? alone.name : columnWords(given), madeFrom: given };
}

function load({ name, prefix, publisher, keep = () => true, publisherOf = () => publisher }: Source) {
  const raw = read(name);
  const definitions = raw.extensions[assembly].datasetDefinitions;
  const id = (alias: string) => `${prefix}/${alias}`;
  const datasets: Dataset[] = raw.datasets
    .filter((item: any) => keep(item.alias))
    .map((item: any) => {
      const definition = definitions[item.alias] ?? {};
      return {
        id: id(item.alias),
        publisher: publisherOf(item.alias),
        ...titleOf(item, raw.products),
        ...(item.origin ? { origin: item.origin } : {}),
        ...(item.role ? { role: item.role } : {}),
        ...(item.rowMeaning ? { row: item.rowMeaning } : {}),
        ...(definition.description ? { about: definition.description } : {}),
        ...(firstSentence(definition.description ?? '') ? { intro: firstSentence(definition.description) } : {}),
        columns: (definition.properties ?? []).map((column: any) => ({
          name: column.name,
          type: column.logicalType ?? '',
          ...(column.description ? { says: column.description } : {}),
        })),
      };
    });
  const known = new Set(datasets.map((item) => item.id));
  const joins: Join[] = raw.relationships
    .filter((item: any) => item.target.dataset)
    .map((item: any) => ({
      from: id(item.source.dataset),
      to: id(item.target.dataset),
      fromColumns: dotted(item.source.paths),
      toColumns: dotted(item.target.paths),
    }))
    .filter((item: Join) => known.has(item.from) && known.has(item.to) && item.from !== item.to);
  /** What the group each dataset belongs to lists as its inputs. That doesn't say which of them this dataset used. */
  const groupInputs = new Map<string, string[]>();
  for (const product of raw.products) {
    const inputs = product.ports.filter((port: any) => port.direction === 'input').map((port: any) => id(port.dataset));
    if (inputs.length) for (const port of product.ports) if (port.direction === 'output') groupInputs.set(id(port.dataset), inputs);
  }
  return { raw, prefix, publisher, datasets, joins, groupInputs };
}

export const spicy = load({ name: 'spicy-regs', prefix: 'spicy-regs', publisher: 'Spicy Regs', keep: (alias) => alias.startsWith('current-') });
export const congress = load({ name: 'congress-authored', prefix: 'congressional-tech', publisher: 'Congressional Tech' });
/** Real public metadata that is awkward to display: no descriptions, 431-character titles, 700 columns. */
export const hard = load({
  name: 'hard-cases', prefix: 'hard-cases', publisher: 'Open data examples',
  publisherOf: (alias) => alias.startsWith('ncei-') ? 'NOAA NCEI' : alias === 'covid19' ? 'TensorFlow Datasets' : /^(core|out|source)-/.test(alias) ? 'PUDL' : 'Vega Datasets',
});
export const catalogs = [spicy, congress, hard];
export const groupInputs = new Map(catalogs.flatMap((catalog) => [...catalog.groupInputs]));

/** The columns a dataset had in the layout its publisher kept from before. */
export function columnsBefore(alias: string): Column[] {
  const definition = spicy.raw.extensions[assembly].datasetDefinitions[`legacy-${alias}`];
  return definition.properties.map((column: any) => ({ name: column.name, type: column.logicalType ?? '', ...(column.description ? { says: column.description } : {}) }));
}

/** Joins between publishers. The federation profile lists these identifiers and the table that anchors each. */
const across: Join[] = [
  { from: 'congressional-tech/bills', to: 'spicy-regs/current-congress-bills', fromColumns: ['bill_id'], toColumns: ['bill_id'] },
  { from: 'congressional-tech/members', to: 'spicy-regs/current-members', fromColumns: ['bioguide_id'], toColumns: ['bioguide_id'] },
];

export const datasets = catalogs.flatMap((catalog) => catalog.datasets);
export const joins = [...catalogs.flatMap((catalog) => catalog.joins), ...across];
/** The stated links around one dataset, from whichever set of catalogs holds it. */
export const joinsOf = (id: string) => (liveDatasets.some((item) => item.id === id) ? liveJoins : joins);
export const find = (id: string) => {
  const found = datasets.find((item) => item.id === id) ?? liveDatasets.find((item) => item.id === id);
  if (!found) throw new Error(`No dataset ${id}`);
  return found;
};

export function catalogFile(slug: string): CatalogFile {
  const live = liveFiles.find((item) => item.slug === slug);
  if (live) return live.file;
  const catalog = catalogs.find((item) => item.prefix === slug);
  if (!catalog) throw new Error(`No catalog ${slug}`);
  return {
    publisher: catalog.publisher,
    entries: catalog.datasets.map(({ about: _about, intro, columns, ...item }) => ({
      ...item,
      ...(item.row ? { row: firstSentence(item.row) } : intro ? { row: intro } : {}),
      columns: columns.map((column) => column.name),
      joins: new Set(joins.flatMap((join) => (join.from === item.id ? [join.to] : join.to === item.id ? [join.from] : []))).size,
    })),
  };
}
