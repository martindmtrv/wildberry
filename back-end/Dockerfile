# syntax=docker/dockerfile:1

# Bun runs the TypeScript sources directly, so there is no build stage.
FROM oven/bun:1

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY tsconfig.json ./
COPY certs ./certs
COPY src ./src

ENV NODE_ENV=production
ENV PORT=3000
# The database (PGlite) and logs; mount a volume here to keep them
ENV PGLITE_DATA_DIR=/data/db
ENV LOG_DIR=/data/logs
RUN mkdir -p /data/logs && chown -R bun:bun /data
VOLUME /data

USER bun
EXPOSE 3000

CMD ["bun", "src/server.ts"]
