# syntax=docker/dockerfile:1
# ==============================================================================
# [1] Main CS Backend Image (Express 5 + Socket.IO + SSE + DB Migration CLI)
# Pure JS/TS on Bun (`oracledb` thin mode) — skips native `mediasoup` C++ build.
# Build from repo root: docker build -t wondr-cs-backend -f Dockerfile .
# ==============================================================================

FROM oven/bun:1-slim AS deps
WORKDIR /app

COPY package.json bun.lock ./
# Skip `mediasoup` native C++ worker postinstall (only SFU uses mediasoup)
RUN bun install --production --frozen-lockfile --ignore-scripts \
 && rm -rf node_modules/mediasoup

FROM oven/bun:1-slim AS runtime
LABEL org.opencontainers.image.source="https://github.com/AzzBAN/wondr-call-cs-backend"
LABEL org.opencontainers.image.description="wondr Care — Main CS Backend (Express 5 + Socket.IO + SSE)"
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    TZ=UTC

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json tsconfig.json ./
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun scripts ./scripts
COPY --chown=bun:bun db ./db
COPY --chown=bun:bun docs/openapi.yaml ./docs/openapi.yaml

USER bun
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health'); process.exit(r.ok ? 0 : 1)"]

CMD ["bun", "src/index.ts"]
