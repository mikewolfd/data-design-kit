/** What the browser tab calls a page. The server and the page's own buttons both take the words from here. */

export function searchTitle(query: string, publisher?: string): string {
  const from = publisher ? ` from ${publisher}` : '';
  return query ? `${query}${from}: search` : `Find data${from}`;
}

export const rowsTitle = (dataset: string, where?: string): string =>
  `Rows of ${dataset}${where ? ` where ${where}` : ''}`;

/** What Ask calls SQL that a reader has changed, because the question it started from no longer says what it does. */
export const ownSql = 'Your own SQL';
/** What Ask calls a page that opened on the SQL in its address, most often from someone's AI assistant. */
export const linkedSql = 'The answer to the SQL in this link';

export const askTitle = (dataset: string, question?: string): string =>
  question ? `${question} · ${dataset}` : `Ask ${dataset} a question`;

export const followTitle = (dataset?: string, row?: string): string =>
  dataset ? `${row ? `${row}: follow` : 'Follow'} a row of ${dataset}` : 'Follow a row';

/** The site's name comes last, so tabs that sit side by side start with what differs. */
export const tabTitle = (title: string, site: string): string =>
  title === site ? title : `${title} · ${site}`;
