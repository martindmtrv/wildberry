# syntax=docker/dockerfile:1

# The API and the dashboard in one image. The dashboard listens on 3001 and
# forwards its API calls to the API on 3000, inside the container.

FROM oven/bun:1 AS dashboard
WORKDIR /app
COPY front-end/package.json front-end/bun.lock ./
RUN bun install --frozen-lockfile
COPY front-end .
RUN bun run build

FROM oven/bun:1

# Bun runs the API's TypeScript sources directly, so it has no build stage.
WORKDIR /app/back-end
COPY back-end/package.json back-end/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY back-end/tsconfig.json ./
COPY back-end/certs ./certs
COPY back-end/src ./src

WORKDIR /app/front-end
COPY --from=dashboard /app/package.json ./
COPY --from=dashboard /app/node_modules ./node_modules
COPY --from=dashboard /app/.next ./.next
COPY --from=dashboard /app/public ./public
COPY --from=dashboard /app/next.config.ts ./

WORKDIR /app
COPY docker-entrypoint.sh ./

ENV NODE_ENV=production
ENV PORT=3000
ENV DASHBOARD_PORT=3001
ENV API_BASE_URL=http://127.0.0.1:3000/api/v1
# The database (PGlite) and logs; mount a volume here to keep them
ENV PGLITE_DATA_DIR=/data/db
ENV LOG_DIR=/data/logs
RUN mkdir -p /data/logs && chown -R bun:bun /data
VOLUME /data

USER bun
EXPOSE 3000 3001

CMD ["./docker-entrypoint.sh"]
