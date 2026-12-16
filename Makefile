# Omnistor — operator entry points. Everything here is safe to re-run.
#
# First run by hand, in order:
#   cp .env.example .env && chmod 600 .env   # then fill it in: HOST_DATA_DIR,
#                                            # COMPOSE_PROFILES, and the rest
#   make env-check
#   make init-storage
#   make up
#   make verify
# A deploy from GitHub runs the same targets (.github/workflows/deploy.yml),
# with the runner's environment supplying whatever .env does not.
#
# Configuration: every stack target first runs `env-render`, which merges the
# override file (.env, non-empty values) over the environment into
# .env.compose / .env.app (see deploy/env.sh). Compose is only ever run through
# deploy/compose.sh, which reads those files and nothing else. Nothing here
# reads .env directly: an `include .env` would hand every secret in it to make
# and to every recipe.

SHELL := /bin/bash
DC    := deploy/compose.sh

.DEFAULT_GOAL := help
.PHONY: help init-storage up down logs ps rebuild restart test typecheck build-web verify env-render env-check env-clean lan-check

help: ## show this help
	@printf '\nomnistor targets:\n\n'
	@grep -hE '^[a-z][a-zA-Z0-9_-]*:.*?## ' $(MAKEFILE_LIST) \
	  | sort | awk -F':.*?## ' '{printf "  \033[1m%-14s\033[0m %s\n", $$1, $$2}'
	@printf '\n'

# --- storage ---------------------------------------------------------------

init-storage: env-render ## create HOST_DATA_DIR (0750) + mount sentinel, verifying the partition
	@deploy/init-storage.sh

# --- stack -----------------------------------------------------------------

env-render: ## merge .env overrides over the environment into .env.compose / .env.app
	@bash deploy/env.sh render

env-clean: ## delete the rendered config files (they hold secrets)
	@rm -f .env.compose .env.app

# Refuses a config that cannot work, scoped to the profiles COMPOSE_PROFILES
# selects: HOST_DATA_DIR unset or not under STORAGE_ROOT; TUNNEL_TOKEN empty
# with `tunnel`; LAN_HOSTNAME / LAN_BIND_IP / CF_DNS_API_TOKEN missing with
# `lan`; LAN_HOSTNAME set WITHOUT `lan` (the app would advertise a LAN path
# nothing serves); unknown profile names. Compose cannot do the per-profile
# part itself — see the note on cloudflared in docker-compose.yml — so start
# the stack through make. Logic lives in deploy/env.sh.
env-check: env-render ## check the config is complete for the profiles in COMPOSE_PROFILES
	@bash deploy/env.sh check

# --wait: return only once the app's healthcheck passes, and fail if it does
# not, so a broken deploy fails the GitHub job instead of looking green.
up: env-check ## build if needed, start the stack, and wait until it is healthy
	@$(DC) up -d --build --wait --wait-timeout 180
	@$(DC) ps

# Every profile named explicitly, so a service whose profile was dropped from
# COMPOSE_PROFILES since it was started (say, a lan-proxy still publishing
# ports) is stopped too rather than left running outside the config.
down: env-render ## stop and remove the containers (the HOST_DATA_DIR data is untouched)
	@$(DC) --profile tunnel --profile lan down

restart: env-check ## restart the app container without rebuilding
	@$(DC) restart app

logs: env-render ## follow logs for every running container
	@$(DC) logs -f --tail=100

ps: env-render ## show container status and published ports (lan-proxy only, or none)
	@$(DC) ps

rebuild: env-check ## rebuild the image from scratch and recreate the containers
	@$(DC) build --no-cache --pull
	@$(DC) up -d --force-recreate
	@$(DC) ps

# --- local development ------------------------------------------------------

test: ## run the test suite on the host
	@npm test

typecheck: ## type-check without emitting
	@npm run typecheck

build-web: ## build the Preact bundle into web/dist (the only build step)
	@node scripts/build-web.mjs

# --- verification -----------------------------------------------------------

verify: env-render ## run the isolation checks (ports, rootfs, /data, STORAGE_ROOT, neighbour)
	@deploy/verify.sh

lan-check: env-render ## re-check just the LAN ingress (DNS, TLS, and that the app stays unreachable)
	@LAN_CHECK_ONLY=1 deploy/verify.sh
