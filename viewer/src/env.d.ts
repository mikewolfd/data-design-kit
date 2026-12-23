/// <reference types="astro/client" />

declare module 'cloudflare:workers' {
  export const env: Record<string, unknown>;
}

/** Where the packed query engine is, once the site is built. */
declare module 'virtual:duckdb-engine' {
  const url: string;
  export default url;
}
