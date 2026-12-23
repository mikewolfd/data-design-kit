import { compare, type Changes } from '../../style-guide/src/data/changes';
import { isObject } from '../domain/exact';
import type { Catalog, CatalogField, CatalogSnapshot } from '../domain/types';
import type { DatasetView } from '../lib/screens/dataset-view';
import { versionDateNames } from '../lib/screens/facts';
import { objectOf } from '../lib/display';
import { columnsOf, columnWords, type Column } from '../lib/screens/names';
import type { ViewerPlatformContainer } from './ports';

/** The columns a publisher's own report says this dataset had before. */
export async function columnsReported(
  container: ViewerPlatformContainer,
  snapshot: CatalogSnapshot,
  alias: string,
): Promise<Column[] | undefined> {
  let report: unknown;
  try {
    report = await container.catalogService.impact(snapshot.id, snapshot.identity.catalogSha256);
  } catch {
    return undefined;
  }
  if (!isObject(report) || report.available !== true) return undefined;
  const base = objectOf(report.base) as Partial<Catalog>;
  const id = snapshot.catalog.datasets.find((item) => item.alias === alias)?.id;
  const old = base.datasets?.find((item) => item.id === id);
  const definitions = objectOf(
    objectOf(base.extensions?.['urn:ddk:catalog:assembly']).datasetDefinitions,
  );
  const fields = old && objectOf(definitions[old.alias]).properties;
  return Array.isArray(fields) ? columnsOf(fields as CatalogField[]) : undefined;
}

export type Comparison = { id: string; label: string };
export type Compared = {
  /** Everything this dataset can be compared with. The first is the one a page opens on. */
  choices: Comparison[];
  chosen: string;
  /** Set when both sides list their columns. */
  columns?: Changes;
  /** The two sides, in the publisher's words. */
  before: string;
  now: string;
  /** What each recorded version says about itself, when only versions differ. */
  facts?: { name: string; before: string; now: string }[];
};

type Page = { container: ViewerPlatformContainer; snapshot: CatalogSnapshot; view: DatasetView };

export async function choicesOf({ container, snapshot, view }: Page) {
  const before = await columnsReported(container, snapshot, view.place.dataset!);
  const said = before && compare(before, view.columns);
  /* A report that found nothing different in this dataset has nothing to show about it. */
  const reported =
    said && said.gone.length + said.arrived.length + said.retyped.length ? said : undefined;
  const at = view.editions.findIndex((edition) => edition.here);
  /* Editions are listed newest first, so the next one is the one this replaced. It is the likeliest question, so it leads. */
  const editions = view.editions
    .filter((edition) => !edition.here)
    .sort(
      (a, b) =>
        Number(b.key === view.editions[at + 1]?.key) - Number(a.key === view.editions[at + 1]?.key),
    );
  const choices: Comparison[] = [
    ...(reported ? [{ id: 'report', label: 'The version the publisher compared it with' }] : []),
    ...editions.map(({ key, label }) => ({ id: `edition:${key}`, label: `Edition ${label}` })),
    ...view.versions
      .filter((version) => version.id !== view.version)
      .map(({ id, label }) => ({ id: `version:${id}`, label })),
  ];
  return { reported, choices };
}

/** Compares what the catalog wrote down. It never reads rows, so it never claims that rows changed or did not. */
export async function comparedWith(
  page: Page,
  asked: string | null,
): Promise<Compared | undefined> {
  const { snapshot, view } = page;
  const { reported, choices } = await choicesOf(page);
  const chosen = choices.find((choice) => choice.id === asked) ?? choices[0];
  if (!chosen) return undefined;
  const shared = { choices, chosen: chosen.id };
  if (chosen.id === 'report')
    return {
      ...shared,
      columns: reported!,
      before: 'The publisher’s earlier version',
      now: 'The current one',
    };
  if (chosen.id.startsWith('edition:')) {
    const alias = chosen.id.slice('edition:'.length);
    const other = columnsOf(snapshot.definitions?.[alias]?.properties);
    const at = view.editions.findIndex((edition) => edition.here);
    const here = `Edition ${view.editions[at]?.label ?? 'this one'}`;
    /* Editions are listed newest first. The earlier of the two is always the one before. */
    const later = view.editions.findIndex((edition) => edition.key === alias) < at;
    const [old, now] = later ? [view.columns, other] : [other, view.columns];
    return {
      ...shared,
      ...(old.length && now.length ? { columns: compare(old, now) } : {}),
      before: later ? here : chosen.label,
      now: later ? chosen.label : here,
    };
  }
  const versions = snapshot.catalog.versions;
  const other = versions.find((item) => item.id === chosen.id.slice('version:'.length));
  const here = versions.find((item) => item.id === view.version);
  const said = (value: unknown): string =>
    typeof value === 'number'
      ? value.toLocaleString('en-US')
      : typeof value === 'string'
        ? value
        : typeof objectOf(value).$number === 'string'
          ? String(objectOf(value).$number)
          : '';
  const dates = { ...other?.dates, ...here?.dates };
  const units = [
    ...new Set([...(other?.coverage ?? []), ...(here?.coverage ?? [])].map(({ unit }) => unit)),
  ];
  const count = (version: typeof here, unit: string) =>
    said(version?.coverage?.find((item) => item.unit === unit)?.observed);
  const facts = [
    ...units.map((unit) => ({
      name: columnWords(unit),
      before: count(other, unit),
      now: count(here, unit),
    })),
    ...(Object.keys(dates) as (keyof typeof dates)[]).map((key) => ({
      name: dateNames[key] ?? columnWords(key),
      before: said(other?.dates?.[key]),
      now: said(here?.dates?.[key]),
    })),
  ].filter((fact) => fact.before || fact.now);
  return { ...shared, facts, before: chosen.label, now: 'The version you are looking at' };
}
const dateNames: Record<string, string> = {
  ...versionDateNames,
  createdAt: 'Made',
};
