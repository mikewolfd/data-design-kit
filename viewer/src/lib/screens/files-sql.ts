/** DuckDB SQL that takes someone's own AI assistant from a catalog's address to the files behind its tables. */

const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;
const listed = (texts: string[]) =>
  texts.length > 1
    ? `[\n    ${texts.map(quoted).join(',\n    ')}\n  ]`
    : `[${texts.map(quoted).join()}]`;
const fenced = (sql: string) => `\`\`\`sql\n${sql}\n\`\`\``;

/** A catalog as one JSON file, without the parts only its publisher's tools need. */
export const catalogHref = (origin: string, id: string) =>
  `${origin}/api/catalogs/${encodeURIComponent(id)}?compact=1`;

/** What the reader's assistant puts a word of the question in place of. */
const someWord = 'WORD';

/**
 * Lists every table of the catalogs at these addresses, with its files. A table's version ties it to its files,
 * and one made of several files keeps their addresses apart from its own.
 *
 * DuckDB 1.x reads AND, = and IS before ->>, so every ->> that is compared stands in brackets.
 */
export const tablesSql = (addresses: string[]): string =>
  fenced(`CREATE OR REPLACE TEMP TABLE tables AS
WITH c AS (
  SELECT id, catalog AS j
  FROM read_json(${listed(addresses)}, columns = {id: 'VARCHAR', catalog: 'JSON'})
),
  d AS (SELECT id, unnest(j->'$.datasets[*]') AS d FROM c),
  v AS (SELECT id, unnest(j->'$.versions[*]') AS v FROM c),
  r AS (SELECT id, unnest(j->'$.representations[*]') AS r FROM c)
SELECT d.id AS catalog, d->>'$.alias' AS alias, d->>'$.title' AS title,
  d->>'$.rowMeaning' AS one_row, d->>'$.layer' AS layer, d->>'$.origin' AS origin,
  d->>'$.contract.description.limitations' AS limitations,
  CASE WHEN len(r->>'$.members[*].path') > 0 THEN r->>'$.members[*].path'
    WHEN (r->>'$.location') IS NOT NULL THEN [r->>'$.location'] END AS files
FROM d
LEFT JOIN v ON v.id = d.id AND (v->>'$.dataset') = (d->>'$.alias')
LEFT JOIN r ON r.id = d.id AND (r->>'$.version') = (v->>'$.id');

SELECT catalog, alias, title, layer FROM tables
WHERE concat_ws(' ', alias, title, one_row) ILIKE '%${someWord}%';`);

/** Reads one table that `tablesSql` listed. */
export const oneTableSql = (catalog = 'CATALOG', alias = 'ALIAS'): string =>
  fenced(`SELECT one_row, layer, origin, limitations, len(files) AS files FROM tables WHERE catalog = ${quoted(catalog)} AND alias = ${quoted(alias)};
SET VARIABLE files = (SELECT files FROM tables WHERE catalog = ${quoted(catalog)} AND alias = ${quoted(alias)});
DESCRIBE SELECT * FROM read_parquet(getvariable('files'));`);

/** More addresses than this would bury the rest of a prompt, so the catalog is asked for them. */
const mostWritten = 3;

/** Reads the files of one table, given its addresses. */
export function filesSql(files: string[], catalogAddress: string, representation: string): string {
  const count = 'SELECT count(*) FROM read_parquet(';
  if (files.length <= mostWritten)
    return fenced(`${count}${files.length === 1 ? quoted(files[0]!) : listed(files)});`);
  return fenced(`SET VARIABLE files = (
  SELECT r->>'$.members[*].path'
  FROM (SELECT unnest(catalog->'$.representations[*]') AS r FROM read_json(${quoted(catalogAddress)}, columns = {catalog: 'JSON'}))
  WHERE (r->>'$.id') = ${quoted(representation)}
);
${count}getvariable('files'));`);
}
