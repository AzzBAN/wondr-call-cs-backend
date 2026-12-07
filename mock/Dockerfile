# syntax=docker/dockerfile:1
# ==============================================================================
# [6] Interactive Mockup UI & Same-Origin Proxy (`mock/`)
# Serves / (portal), /agent (Staff Workspace), /client (wondr Mobile) and proxies
# /api/**, /wondr/**, /health*, and /ws/signaling (HTTP + WS) on the same origin.
# Build from repo root: docker build -t ghcr.io/azzban/wondr-cs-mock -f mock/Dockerfile .
# ==============================================================================

FROM oven/bun:1-slim AS deps
WORKDIR /app

COPY package.json bun.lock ./
# `mediasoup-client` and `socket.io-client` live in devDependencies; skip `mediasoup` C++ postinstall
RUN bun install --frozen-lockfile --ignore-scripts \
 && rm -rf node_modules/mediasoup node_modules/oracledb node_modules/swagger-ui-dist node_modules/socket.io

FROM oven/bun:1-slim AS runtime
LABEL org.opencontainers.image.source="https://github.com/AzzBAN/wondr-call-cs-backend"
LABEL org.opencontainers.image.description="wondr Care — Interactive Agent & Client Mockup UI"
WORKDIR /app

ENV NODE_ENV=production \
    MOCK_PORT=5173 \
    MOCK_BACKEND_URL=http://backend:3000 \
    MOCK_CORE_URL=http://core-sim:4000

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json tsconfig.json ./
COPY --chown=bun:bun mock ./mock

USER bun
EXPOSE 5173

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:' + (process.env.MOCK_PORT || 5173) + '/'); process.exit(r.ok ? 0 : 1)"]

CMD ["bun", "mock/server.ts"]
