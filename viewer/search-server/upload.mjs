/**
 * Puts one catalog's index in R2. `current.json` goes last, so a search never meets half an index.
 * It writes to Wrangler's local copy of the bucket unless `--remote` is given.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const [given, bucket, ...rest] = process.argv.slice(2);
if (!given || !bucket || rest.some((word) => word !== '--remote')) {
  console.error('Usage: npm run upload -- <index folder of one catalog> <bucket> [--remote]');
  process.exit(1);
}
const folder = resolve(given);
const { tables } = JSON.parse(readFileSync(join(folder, 'current.json'), 'utf8'));
const files = [...new Set(tables.map(({ index }) => index))]
  .flatMap((index) => readdirSync(join(folder, index)).map((file) => `${index}/${file}`))
  .concat('current.json');
/* Wrangler refuses larger files. */
const large = files.filter((file) => statSync(join(folder, file)).size > 300 * 1024 * 1024);
if (large.length) {
  console.error(
    `Over 300 MB, so upload with rclone instead, current.json last: ${large.join(', ')}`,
  );
  process.exit(1);
}
for (const file of files)
  execFileSync(
    'npx',
    [
      ...['wrangler', 'r2', 'object', 'put', `${bucket}/${basename(folder)}/${file}`],
      ...['--file', join(folder, file), '--config', 'wrangler.jsonc'],
      rest.length ? '--remote' : '--local',
    ],
    { cwd: import.meta.dirname, stdio: 'inherit', timeout: 10 * 60_000 },
  );
