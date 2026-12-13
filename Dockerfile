# syntax=docker/dockerfile:1.7
# ============================================================================
# rBoard – produkční image
# Jeden image pro API, worker i migrace (stejný kód, jiný příkaz).
# Build: docker build -t rboard:latest .
# ============================================================================

FROM oven/bun:1.4-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
# Všechny závislosti včetně dev (Vite, TypeScript) – build je potřebuje.
RUN bun install --frozen-lockfile

FROM oven/bun:1.4-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN bun run build

# Jen produkční závislosti – dev balíčky (TypeScript, Vite+) do image nepatří.
FROM oven/bun:1.4-alpine AS prod-deps
WORKDIR /app
COPY package.json bun.lock ./
# Jen produkční závislosti do runtime. `--production` je přepínač, ne hodnota.
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4-alpine AS runtime
WORKDIR /app

# Postgres client pro migrace a runtime utilita pro healthcheck.
RUN apk add --no-cache postgresql-client bash curl tini

ENV NODE_ENV=production \
    PORT=3000 \
    RBOARD_SERVICE=rboard-api

# Nezbytné soubory pro běh (žádné dev závislosti).
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json bun.lock ./
COPY server ./server
COPY db ./db
COPY scripts ./scripts
COPY --from=build /app/dist ./dist

# Aplikace neběží jako root.
RUN addgroup -S rboard && adduser -S rboard -G rboard \
    && chown -R rboard:rboard /app
USER rboard

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/healthz || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
# Start: čekání na DB, migrace, bootstrap admina, API.
CMD ["bun", "run", "server/start.ts"]
