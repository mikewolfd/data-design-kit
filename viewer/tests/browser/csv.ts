import { readFile } from 'node:fs/promises';
import type { Download } from '@playwright/test';

/** The cells of a saved spreadsheet, line by line. Written apart from the page's own code, so it can check it. */
export async function cellsOf(download: Download): Promise<string[][]> {
  const text = (await readFile((await download.path())!, 'utf8')).replace(/^\uFEFF/, '');
  const lines: string[][] = [[]];
  let rest = text.replace(/\r\n$/, '');
  while (rest !== '' || lines.at(-1)!.length === 0) {
    const [all, quoted, plain, end] = /^(?:"((?:[^"]|"")*)"|([^,\r\n]*))(,|\r\n|$)/.exec(rest)!;
    lines.at(-1)!.push(quoted === undefined ? plain! : quoted.replaceAll('""', '"'));
    rest = rest.slice(all.length);
    if (end === '\r\n') lines.push([]);
    if (end === '') break;
    if (end === ',' && rest === '') {
      lines.at(-1)!.push('');
      break;
    }
  }
  return lines;
}
