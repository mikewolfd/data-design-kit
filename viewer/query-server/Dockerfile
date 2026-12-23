# Built with viewer/ as its folder, because the server shares the SQL rules in src/lib/engine.
FROM node:22 AS build
WORKDIR /app/query-server
COPY package.json package-lock.json tsconfig.json /app/
RUN cd /app && npm ci --ignore-scripts
COPY src /app/src
COPY query-server /app/query-server
RUN npm ci && npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production DUCKDB_EXTENSIONS=/app/extensions PORT=8080
COPY --from=build /etc/ssl/certs /etc/ssl/certs
COPY --from=build /app/query-server/node_modules ./node_modules
COPY --from=build /app/query-server/dist ./dist
COPY --from=build /app/query-server/package.json ./
# DuckDB's own part for reading over the web. It is signed, and DuckDB checks that when it loads.
RUN node --input-type=module -e "import { DuckDBInstance } from '@duckdb/node-api'; const c = await (await DuckDBInstance.create(':memory:', { extension_directory: process.env.DUCKDB_EXTENSIONS })).connect(); await c.run('INSTALL httpfs'); await c.run('LOAD httpfs');"
USER node
EXPOSE 8080
CMD ["node", "dist/server.js"]
