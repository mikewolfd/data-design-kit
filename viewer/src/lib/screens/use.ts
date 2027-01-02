/** Ready-to-paste starts for one dataset. Each carries the publisher's cautions, because people copy the text and not the page. */
import type { Way } from '../../../style-guide/src/components/UseIt';
import type { DatasetView } from './dataset-view';
import { madeBy } from '../../../style-guide/src/data/made';
import { datasetPrompt } from './assistant';
import { displayPublicDataUrl } from './brand-labels';
import type { ViewerDisplayOverrides } from '../theme';
import { lineText, listOf } from './facts';
import { screenHref } from './links';
import { count, type Column } from './names';

const wrapped = (text: string, mark: string, width = 88): string => {
  const lines: string[] = [];
  let line = '';
  for (const word of text.replace(/\s+/g, ' ').trim().split(' ')) {
    if (line && line.length + word.length + 1 > width) {
      lines.push(line);
      line = '';
    }
    line += `${line ? ' ' : ''}${word}`;
  }
  if (line) lines.push(line);
  return lines.map((item) => `${mark} ${item}`).join('\n');
};

const formats = {
  parquet: { python: 'read_parquet', r: 'arrow::read_parquet', sql: (url: string) => url },
  csv: { python: 'read_csv', r: 'readr::read_csv', sql: (url: string) => `read_csv(${url})` },
} as const;
const formatOf = (says: string) =>
  /parquet/i.test(says) ? formats.parquet : /^csv/i.test(says) ? formats.csv : undefined;

/** A few columns to start with, whose names need no special care in any of the languages. */
const starters = (columns: Column[]) =>
  columns
    .map((column) => column.name)
    .filter((name) => /^[A-Za-z]\w{0,60}$/.test(name))
    .slice(0, 5);

export function waysToUse(
  view: DatasetView,
  link: string,
  options?: { display?: ViewerDisplayOverrides },
): Way[] {
  const display = options?.display;
  const made = madeBy(view.made);
  const cautions = [
    ...(made.warn ? [`${made.says}.`] : []),
    ...view.before.map((item) => item.says),
  ];
  const facts = (mark: string) =>
    `${listOf(view.facts)
      .map(({ name, lines }) =>
        wrapped(
          `${name}: ${lines.slice(0, 5).map(lineText).join(' ')}${lines.length > 5 ? ` ${count(lines.length - 5, 'more note')} at ${link}` : ''}`,
          mark,
        ),
      )
      .join(
        '\n',
      )}\n${view.facts.note.length ? `${wrapped(`The publisher’s own note: ${view.facts.note.join(' ')}`, mark)}\n` : ''}`;
  const notes = (mark: string) =>
    facts(mark) +
    (cautions.length
      ? `${[
          wrapped('Before you use it, from the catalog:', mark),
          ...cautions.slice(0, 5).map((text) => wrapped(`- ${text}`, mark)),
          ...(cautions.length > 5
            ? [wrapped(`- ${count(cautions.length - 5, 'more note')} at ${link}`, mark)]
            : []),
        ].join('\n')}\n`
      : '');
  const downloadUrls = view.downloads.map((item) => displayPublicDataUrl(item.url, display));
  const downloadFormats = view.downloads.map((item) => formatOf(item.says));
  const uniformDownloadFormat =
    downloadUrls.length > 0 &&
    downloadFormats.every((item) => item !== undefined && item === downloadFormats[0])
      ? downloadFormats[0]
      : undefined;
  const fallbackFileUrls = (view.files?.urls ?? []).map((url) =>
    displayPublicDataUrl(url, display),
  );
  const urls = uniformDownloadFormat
    ? downloadUrls
    : fallbackFileUrls.length > 0
      ? fallbackFileUrls
      : [];
  const format =
    uniformDownloadFormat ?? (fallbackFileUrls.length > 0 ? formats.parquet : undefined);
  const names = starters(view.columns);
  const quoted = (list: string[]) => list.map((name) => `"${name}"`).join(', ');
  /* An address goes inside quotes in three languages, so one that holds a quote is left for the reader. */
  const safe = urls.length > 0 && urls.every((url) => !/["'\\\n]/.test(url));
  const single = urls.length === 1;
  const pyList = urls.map((url) => `    "${url}",`).join('\n');
  const rList = urls.map((url) => `  "${url}",`).join('\n');
  const sqlList = urls.map((url) => `  '${url}'`).join(',\n');
  const pyRead = single
    ? `data = pd.${format?.python}("${urls[0]}")`
    : `urls = [\n${pyList}\n]\ndata = pd.concat([pd.${format?.python}(u) for u in urls], ignore_index=True)`;
  const rRead = single
    ? `data <- ${format?.r}("${urls[0]}")`
    : `urls <- c(\n${rList.slice(0, -1)}\n)\ndata <- dplyr::bind_rows(lapply(urls, ${format?.r}))`;
  const sqlSource = single
    ? format?.sql(`'${urls[0]}'`)
    : format === formats.csv
      ? `read_csv([\n${sqlList}\n])`
      : `read_parquet([\n${sqlList}\n])`;
  const rPkg = format === formats.csv ? 'readr' : 'arrow';
  const rSetup = single ? '' : 'library(dplyr)\n\n';
  const code: Way[] =
    format && safe
      ? [
          {
            name: 'Python',
            says: single
              ? 'Opens the file and shows its first rows. It needs pandas.'
              : `Reads all ${urls.length} files into one table and shows its first rows. It needs pandas.`,
            text: `import pandas as pd\n\n${notes('#')}${pyRead}\n\nprint(len(data), "rows")\nprint(data${names.length ? `[[${quoted(names)}]]` : ''}.head(10))`,
          },
          {
            name: 'R',
            says: single
              ? `Opens the file and shows its first rows. It needs the ${rPkg} package.`
              : `Reads all ${urls.length} files into one table and shows its first rows. It needs the ${rPkg} and dplyr packages.`,
            text: `${rSetup}${notes('#')}${rRead}\n\nnrow(data)\nhead(data${names.length ? `[c(${quoted(names)})]` : ''}, 10)`,
          },
          {
            name: 'SQL',
            says: single
              ? 'Runs in DuckDB, which reads the file where it is.'
              : `Runs in DuckDB, reading all ${urls.length} files together.`,
            text: `${notes('--')}SELECT ${names.length ? names.map((name) => `"${name}"`).join(', ') : '*'}\nFROM ${sqlSource}\nLIMIT 10;`,
          },
        ]
      : [];
  const assistant: Way[] = view.columns.length
    ? [
        {
          name: 'AI assistant',
          prose: true,
          says: 'Paste this into any AI assistant and add your question. It says how to open the data, what each column means and what to watch for.',
          text: datasetPrompt(view, new URL(link).origin).text,
        },
      ]
    : [];
  return [
    ...assistant,
    ...code,
    {
      name: 'Citation',
      prose: true,
      says: view.citationNote,
      text: view.citation,
    },
  ];
}

export type WholeFile = { href: string; says: string };
/** The one place to get all of the data, when the catalog gives an address for it. */
export function wholeFile(view: DatasetView): WholeFile | undefined {
  const [file, second] = view.downloads;
  if (second)
    return {
      href: `${screenHref('dataset', view.place)}#use`,
      says: `See all ${view.downloads.length} files`,
    };
  if (file) return { href: file.url, says: `Download the full file (${file.says})` };
  return view.original ? { href: view.original, says: 'Open it at the publisher' } : undefined;
}
