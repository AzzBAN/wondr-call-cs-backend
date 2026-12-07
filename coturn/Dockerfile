# syntax=docker/dockerfile:1
# ==============================================================================
# [4] Coturn STUN/TURN Relay Image
# Bakes start-coturn.sh into coturn/coturn so deployments need no script mounts.
# Build from coturn/ or repo root: docker build -t wondr-coturn ./coturn
# ==============================================================================

ARG COTURN_VERSION=4.19.2-r0
FROM coturn/coturn:${COTURN_VERSION}
LABEL org.opencontainers.image.source="https://github.com/AzzBAN/wondr-call-cs-backend"
LABEL org.opencontainers.image.description="wondr Care — Coturn STUN/TURN NAT Relay"

COPY --chmod=0755 start-coturn.sh /usr/local/bin/start-coturn.sh

EXPOSE 3478/udp 3478/tcp 5349/tcp

ENTRYPOINT ["/usr/local/bin/start-coturn.sh"]
