/** The page where a person can check an answer that an assistant worked out with SQL. */
import type { CatalogSnapshot, ExactBinding } from '../domain/types';
import { plainIds, plainQuestions } from '../lib/screens/ask';
import { countedOf } from '../lib/screens/counted';
import type { Counted } from '../lib/screens/counts';
import { datasetView, type DatasetView } from '../lib/screens/dataset-view';
import { screenHref } from '../lib/screens/links';
import { mostTables, tableName } from '../lib/screens/tables';

/** A longer address is likely to be cut somewhere between an assistant and a browser. */
const longestSql = 1500;

/** What one row is and what the counts count, for each table that SQL reads. */
export const tablesOf = (
  origin: string,
  snapshot: CatalogSnapshot,
  bindings: Record<string, ExactBinding>,
): Counted[] =>
  Object.entries(bindings).flatMap(([name, { datasetId }]) => {
    const dataset = snapshot.catalog.datasets.find((item) => item.id === datasetId);
    if (!dataset) return [];
    const place = { catalog: snapshot.id, dataset: dataset.alias };
    return [{ ...countedOf(datasetView(snapshot, dataset, place, origin)), as: name }];
  });

/** The Ask page with the SQL filled in, or the page of each dataset where Ask would name the tables differently. */
export function answerPages(
  origin: string,
  snapshot: CatalogSnapshot,
  sql: string,
  bindings: Record<string, ExactBinding>,
): { pages: string[]; opens: boolean } {
  const tables = Object.entries(bindings).flatMap(([name, { datasetId, versionId }]) => {
    const dataset = snapshot.catalog.datasets.find((item) => item.id === datasetId);
    return dataset ? [{ name, versionId, dataset }] : [];
  });
  const views = tables.map(({ name, versionId, dataset }) => ({
    name,
    versionId,
    view: datasetView(snapshot, dataset, { catalog: snapshot.id, dataset: dataset.alias }, origin),
  }));
  const ask =
    sql.length <= longestSql && views.length <= mostTables && askPage(snapshot, sql, views);
  return ask
    ? { pages: [`${origin}${ask}`], opens: true }
    : {
        pages: views.map(({ view }) => `${origin}${screenHref('dataset', view.place)}`),
        opens: false,
      };
}

function askPage(
  snapshot: CatalogSnapshot,
  sql: string,
  views: { name: string; versionId: string; view: DatasetView }[],
): string | undefined {
  for (const lead of views) {
    const plain = plainQuestions(snapshot, lead.view);
    const [id] = plainIds(plain);
    if (!plain || !id || plain.table !== lead.name || plain.binding.versionId !== lead.versionId)
      continue;
    /* The page names each added table after its dataset, so the SQL has to use the same names. */
    const taken = [plain.table];
    const others = views.filter((item) => item !== lead);
    const same = others.every(({ name, versionId, view }) => {
      const given = tableName(view.place.dataset!, taken);
      taken.push(given);
      return given === name && view.read?.versionId === versionId;
    });
    if (!same) continue;
    const base = screenHref('ask', lead.view.place, { q: id, sql });
    const more = new URLSearchParams(others.map(({ view }) => ['table', view.place.dataset!]));
    return others.length ? `${base}&${more}` : base;
  }
  return undefined;
}
