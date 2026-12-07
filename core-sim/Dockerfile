# syntax=docker/dockerfile:1
# ==============================================================================
# [2] Wondr Core Simulator Image (/wondr/** Auth JWKS + /mb/** Core Banking)
# Pure JS/TS on Bun (`oracledb` thin mode) — dev/staging/demo surrounding only.
# Build from repo root: docker build -t wondr-core-sim -f core-sim/Dockerfile .
# ==============================================================================

FROM oven/bun:1-slim AS deps
WORKDIR /app

COPY package.json bun.lock ./
# Skip `mediasoup` C++ build and strip packages unused by core-sim
RUN bun install --production --frozen-lockfile --ignore-scripts \
 && rm -rf node_modules/mediasoup node_modules/swagger-ui-dist node_modules/socket.io

FROM oven/bun:1-slim AS runtime
LABEL org.opencontainers.image.source="https://github.com/AzzBAN/wondr-call-cs-backend"
LABEL org.opencontainers.image.description="wondr Care — Wondr Auth & Core Banking Simulator"
WORKDIR /app

ENV NODE_ENV=development \
    CORE_SIM_PORT=4000 \
    TZ=UTC

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json tsconfig.json ./
COPY --chown=bun:bun core-sim ./core-sim

USER bun
EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:' + (process.env.CORE_SIM_PORT || 4000) + '/health'); process.exit(r.ok ? 0 : 1)"]

CMD ["bun", "core-sim/index.ts"]
