import { readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import react from '@astrojs/react';

/** Every page sits at the root, so rooted asset paths can become relative and the build can be served from any folder. */
const relativePaths = {
  name: 'relative-paths',
  hooks: {
    'astro:build:done': async ({ dir }) => {
      const out = fileURLToPath(dir);
      for (const name of (await readdir(out)).filter((file) => file.endsWith('.html'))) {
        const html = await readFile(out + name, 'utf8');
        await writeFile(out + name, html.replace(/(["'(])\/(assets|fonts)\//g, '$1./$2/'));
      }
      for (const name of (await readdir(out + 'assets')).filter((file) => file.endsWith('.css'))) {
        const css = await readFile(`${out}assets/${name}`, 'utf8');
        await writeFile(`${out}assets/${name}`, css.replaceAll('url(/fonts/', 'url(../fonts/'));
      }
    },
  },
};

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  output: 'static',
  outDir: '../work/style-guide',
  build: { format: 'file', assets: 'assets', inlineStylesheets: 'never' },
  integrations: [react(), relativePaths],
  devToolbar: { enabled: false },
  server: { host: '127.0.0.1', port: 4330 },
});
