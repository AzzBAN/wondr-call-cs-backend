# syntax=docker/dockerfile:1
# ==============================================================================
# [3] Media Server SFU Image (`mediasoup` WebRTC Audio Router)
# Uses Debian (glibc) + C++ fallback toolchain in build stage for mediasoup-worker,
# then copies only runtime dependencies into a clean `oven/bun:1-slim` image.
# Build from repo root: docker build -t wondr-sfu -f sfu/Dockerfile .
# ==============================================================================

FROM oven/bun:1-debian AS deps
WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip build-essential \
 && rm -rf /var/lib/apt/lists/*

COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile \
 && rm -rf node_modules/oracledb node_modules/swagger-ui-dist node_modules/socket.io node_modules/jose

FROM oven/bun:1-slim AS runtime
LABEL org.opencontainers.image.source="https://github.com/AzzBAN/wondr-call-cs-backend"
LABEL org.opencontainers.image.description="wondr Care — mediasoup WebRTC Audio SFU"
WORKDIR /app

# ffmpeg merges the recorded legs into one stereo Ogg Opus file (sfu/recording/merge.ts).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /var/lib/wondr-sfu/recordings \
 && chown -R bun:bun /var/lib/wondr-sfu

ENV NODE_ENV=production \
    SFU_HOST=0.0.0.0 \
    SFU_PORT=4100 \
    SFU_RTC_PORT=44400 \
    SFU_WORKERS=1 \
    SFU_RECORDING_DIR=/var/lib/wondr-sfu/recordings \
    SFU_FFMPEG_PATH=ffmpeg

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json tsconfig.json ./
COPY --chown=bun:bun sfu ./sfu

USER bun
EXPOSE 4100/tcp 44400/udp 44400/tcp

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const h = (!process.env.SFU_HOST || process.env.SFU_HOST === '0.0.0.0') ? '127.0.0.1' : process.env.SFU_HOST; const r = await fetch('http://' + h + ':' + (process.env.SFU_PORT || 4100) + '/health'); process.exit(r.ok ? 0 : 1)"]

CMD ["bun", "sfu/index.ts"]
