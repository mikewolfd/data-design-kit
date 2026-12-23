# Built with viewer/ as its folder, because the server shares the SQL rules in src/lib/engine.
FROM node:22 AS build
WORKDIR /app/query-server
COPY package.json package-lock.json tsconfig.json /app/
RUN cd /app && npm ci --ignore-scripts
COPY src /app/src
COPY query-server /app/query-server
RUN npm ci && npm run build && npm prune --omit=dev

# DuckDB's own part for reading over the web. It is signed, and DuckDB checks that when it loads.
# This step runs on the builder's own processor, because DuckDB doesn't start on an emulated one.
FROM --platform=$BUILDPLATFORM node:22 AS reader
ARG TARGETARCH
WORKDIR /reader
COPY query-server/package.json query-server/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
RUN node --input-type=module -e " \
  import { mkdirSync, writeFileSync } from 'node:fs'; \
  import { gunzipSync } from 'node:zlib'; \
  import duckdb from '@duckdb/node-api'; \
  const folder = duckdb.version() + '/linux_' + process.env.TARGETARCH; \
  const got = await fetch('https://extensions.duckdb.org/' + folder + '/httpfs.duckdb_extension.gz'); \
  if (!got.ok) throw new Error(folder + ' answered ' + got.status); \
  mkdirSync('/extensions/' + folder, { recursive: true }); \
  writeFileSync('/extensions/' + folder + '/httpfs.duckdb_extension', gunzipSync(Buffer.from(await got.arrayBuffer())));"

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production DUCKDB_EXTENSIONS=/app/extensions PORT=8080
COPY --from=build /etc/ssl/certs /etc/ssl/certs
COPY --from=build /app/query-server/node_modules ./node_modules
COPY --from=build /app/query-server/dist ./dist
COPY --from=build /app/query-server/package.json ./
COPY --from=reader /extensions ./extensions
USER node
EXPOSE 8080
CMD ["node", "dist/server.js"]
