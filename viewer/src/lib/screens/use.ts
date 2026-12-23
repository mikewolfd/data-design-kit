/** Ready-to-paste starts for one dataset. Each carries the publisher's cautions, because people copy the text and not the page. */
import type { Way } from '../../../style-guide/src/components/UseIt';
import type { DatasetView } from './dataset-view';
import { madeBy } from '../../../style-guide/src/data/made';
import { screenHref } from './links';
import { count, firstSentence, typeWords, type Column } from './names';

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

const columnsInWords = 150;

export function waysToUse(view: DatasetView, link: string): Way[] {
  const made = madeBy(view.made);
  const cautions = [
    ...(made.warn ? [`${made.says}.`] : []),
    ...view.before.map((item) => item.says),
  ];
  const covers = (mark: string) =>
    view.covers.length
      ? `${[
          wrapped('What it covers:', mark),
          ...view.covers.slice(0, 5).map((text) => wrapped(`- ${text}`, mark)),
        ].join('\n')}\n`
      : '';
  const notes = (mark: string) =>
    covers(mark) +
    (cautions.length
      ? `${[
          wrapped('Before you use it, from the catalog:', mark),
          ...cautions.slice(0, 5).map((text) => wrapped(`- ${text}`, mark)),
          ...(cautions.length > 5
            ? [wrapped(`- ${count(cautions.length - 5, 'more note')} at ${link}`, mark)]
            : []),
        ].join('\n')}\n`
      : '');
  const file = view.downloads.length === 1 ? view.downloads[0] : undefined;
  const format = file && formatOf(file.says);
  const names = starters(view.columns);
  const quoted = (list: string[]) => list.map((name) => `"${name}"`).join(', ');
  /* An address goes inside quotes in three languages, so one that holds a quote is left for the reader. */
  const safe = file && !/["'\\\n]/.test(file.url);
  const code: Way[] =
    format && safe
      ? [
          {
            name: 'Python',
            says: 'Opens the file and shows its first rows. It needs pandas.',
            text: `import pandas as pd\n\n${notes('#')}data = pd.${format.python}("${file.url}")\n\nprint(len(data), "rows")\nprint(data${names.length ? `[[${quoted(names)}]]` : ''}.head(10))`,
          },
          {
            name: 'R',
            says: `Opens the file and shows its first rows. It needs the ${format === formats.csv ? 'readr' : 'arrow'} package.`,
            text: `${notes('#')}data <- ${format.r}("${file.url}")\n\nnrow(data)\nhead(data${names.length ? `[c(${quoted(names)})]` : ''}, 10)`,
          },
          {
            name: 'SQL',
            says: 'Runs in DuckDB, which reads the file where it is.',
            text: `${notes('--')}SELECT ${names.length ? names.map((name) => `"${name}"`).join(', ') : '*'}\nFROM ${format.sql(`'${file.url}'`)}\nLIMIT 10;`,
          },
        ]
      : [];
  const columns = view.columns
    .slice(0, columnsInWords)
    .map((column) => {
      const says = column.says && firstSentence(column.says);
      const kind = column.type ? ` (${typeWords(column.type).toLowerCase()})` : '';
      return `- ${column.name}${kind}${says ? `: ${says}` : ''}`;
    })
    .join('\n');
  const rest = view.columns.length - columnsInWords;
  const assistant: Way[] = view.columns.length
    ? [
        {
          name: 'AI assistant',
          prose: true,
          says: `Paste this before your question${file ? ', and attach the file' : ''}. It tells the assistant what each column means and what to watch for.`,
          text: [
            `You are helping me read one dataset: ${view.title}, published by ${view.publisher}.${file ? ` The file is at ${file.url}.` : ''}`,
            view.row
              ? `One row: ${firstSentence(view.row) || view.row}`
              : 'The publisher does not say what one row is. Do not assume it.',
            `Who made the values: ${made.says}.${made.also ? ` ${made.also}.` : ''}`,
            ...(cautions.length
              ? [`Before you count:\n${cautions.map((text) => `- ${text}`).join('\n')}`]
              : []),
            ...(view.covers.length
              ? [`What it covers:\n${view.covers.map((text) => `- ${text}`).join('\n')}`]
              : []),
            ...(view.leavesOut.length
              ? [`What it leaves out:\n${view.leavesOut.map((text) => `- ${text}`).join('\n')}`]
              : []),
            'When you answer, name the columns you used and show the rows behind any number. If these columns cannot answer my question, say so and stop. Do not fill gaps from memory.',
            `Columns:\n${columns}${rest > 0 ? `\n- and ${count(rest, 'more column')}, listed at ${link}` : ''}`,
          ].join('\n\n'),
        },
      ]
    : [];
  return [
    ...code,
    ...assistant,
    {
      name: 'Citation',
      prose: true,
      says: view.citationIsOurs
        ? view.citesCatalogOnly
          ? 'The publisher gave no citation. This one names the catalog, so add the original source if you know it.'
          : 'The publisher gave no citation, so this one uses the names the catalog lists.'
        : 'In the publisher’s own words.',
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
