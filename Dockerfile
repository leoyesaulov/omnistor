# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Omnistor — multi-stage image.
#
# There is NO server build step: Node 26 runs TypeScript directly, so the
# runtime entrypoint is literally `node src/index.ts`. The only thing that
# needs building is the Preact web bundle, which is what the build stage is
# for. The runtime stage installs production dependencies only, so esbuild
# and the TypeScript compiler never ship.
#
# Base images are pinned by digest (tag kept alongside for human readability).
# To refresh a pin:
#   docker buildx imagetools inspect node:26.14.0-trixie | head -2
# ---------------------------------------------------------------------------

# ----------------------------- build stage ---------------------------------
# Debian-based (glibc) so the @esbuild/linux-x64 prebuilt binary matches.
FROM node:26.14.0-trixie@sha256:7cac8c49096be811e6fd4b965ace0998580f863837b09ad882cc236c461ac48a AS web-build

WORKDIR /build

COPY package.json package-lock.json ./
# --ignore-scripts: nothing in this tree needs install scripts, and esbuild
# still works because its binary arrives via the @esbuild/linux-x64 platform
# package rather than a postinstall download.
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY scripts/ ./scripts/
COPY web/ ./web/

# Produces /build/web/dist (bundle + index.html + css).
RUN node scripts/build-web.mjs

# ---------------------------- runtime stage --------------------------------
FROM node:26.14.0-alpine3.25@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS runtime

# production: this is what makes the app's DEV_BYPASS_EMAIL auth bypass
# impossible to enable in the deployed container — src/auth.ts refuses to
# initialize it when NODE_ENV=production. docker-compose.yml sets it again via
# `environment:` so a stray NODE_ENV in .env cannot override it.
ENV NODE_ENV=production \
    PORT=8787 \
    DATA_DIR=/data \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false

WORKDIR /app

COPY package.json package-lock.json ./
# --omit=dev: only hono, @hono/node-server, jose and preact land in the image.
# All four are pure JS, so there is no native compilation and no toolchain.
RUN npm ci --omit=dev --ignore-scripts \
 && npm cache clean --force \
 && rm -rf /root/.npm /tmp/*

COPY src/ ./src/
COPY --from=web-build /build/web/dist/ ./web/dist/

# NOTE — deliberately no `USER` directive. Docker here runs ROOTLESS, where
# container uid 0 maps to host uid 1000 (`omni`, an ordinary unprivileged
# account) and container uid 1000 maps to host uid 100999, a subuid that no
# host account owns. Baking `USER node` (uid 1000) in would make the bind
# mount at /data owned by host uid 100999 — i.e. you could not read your own
# files without sudo. So the uid is chosen by the deployment, not the image:
# docker-compose.yml sets `user: "0:0"` and strips the container down with
# cap_drop: ALL + no-new-privileges + a read-only root filesystem.
# Please do not "fix" this by adding a USER line.

EXPOSE 8787

# This service publishes no port in docker-compose.yml either: only cloudflared
# and lan-proxy can reach it, over the internal docker network. lan-proxy is
# the one container with a published port, and it binds a single LAN address.
CMD ["node", "src/index.ts"]
