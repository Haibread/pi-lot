FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS builder

WORKDIR /usr/local/src/pi-bot
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY agent ./agent

FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389

# git and ripgrep are tools the coding agent shells out to. The upgrade picks up
# Debian security fixes newer than the base image. npm is removed: its bundled
# tar (^7.5.x) has fixable HIGH CVEs that only tar 8 fixes, and no npm release
# bundles it; the runtime needs no package manager.
# hadolint ignore=DL3008
RUN apt-get update \
 && apt-get upgrade --yes \
 && apt-get install --yes --no-install-recommends ca-certificates git ripgrep \
 && rm -rf /var/lib/apt/lists/* /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
 && groupadd --system --gid 65532 pi-bot \
 && useradd --system --uid 65532 --gid pi-bot \
      --home /var/lib/pi-bot --no-create-home --shell /usr/sbin/nologin pi-bot \
 && mkdir -p /var/lib/pi-bot/workspace \
 && chown -R pi-bot:pi-bot /var/lib/pi-bot

COPY --from=builder /usr/local/src/pi-bot /usr/local/lib/pi-bot

ENV NODE_ENV=production \
    HOME=/var/lib/pi-bot \
    PI_CODING_AGENT_DIR=/var/lib/pi-bot/.pi/agent \
    PI_WORKSPACE=/var/lib/pi-bot/workspace \
    PI_SESSIONS_DIR=/var/lib/pi-bot/sessions \
    BOT_STATE_FILE=/var/lib/pi-bot/state/bot.json \
    HEARTBEAT_FILE=/tmp/pi-bot.heartbeat

WORKDIR /var/lib/pi-bot/workspace
USER 65532:65532

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD ["node", "/usr/local/lib/pi-bot/src/healthcheck.ts"]

ENTRYPOINT ["node", "/usr/local/lib/pi-bot/src/main.ts"]
