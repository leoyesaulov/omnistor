# ---------------------------------------------------------------------------
# LAN ingress: Caddy with the Cloudflare DNS plugin.
#
# Why a build at all, when cloudflared ships as a pinned upstream image: the
# ACME DNS-01 challenge needs the `caddy-dns/cloudflare` provider, which is not
# in the official Caddy image. DNS-01 is not optional here — the LAN hostname
# resolves to a private address, so no CA can ever reach it for an HTTP-01
# challenge.
#
# This is the one self-built image in the stack and therefore the one place
# the "pinned upstream only" rule is relaxed. Both stages are pinned by digest
# and the plugin by module version, so the relaxation is bounded.
# Refresh with: docker manifest inspect caddy:<ver>-alpine
# ---------------------------------------------------------------------------
FROM caddy:2.11.9-builder-alpine@sha256:eb9c50343f779a125fd9d5fc3fbafcde2bafb6d61454af0bdad174f3a4eb6ae6 AS build

RUN xcaddy build --with github.com/caddy-dns/cloudflare@v0.2.4

FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

COPY --from=build /usr/bin/caddy /usr/bin/caddy

# Sanity: fail the build, not the deploy, if the plugin did not make it in.
RUN caddy list-modules | grep -q '^dns.providers.cloudflare$'
