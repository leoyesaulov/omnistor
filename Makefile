# Omnistor — operator entry points. Everything here is safe to re-run.
#
# First run, in order:
#   cp .env.example .env && chmod 600 .env   # then fill it in
#   make init-storage
#   make up
#   make verify

SHELL := /bin/bash
DC    := docker compose

.DEFAULT_GOAL := help
.PHONY: help init-storage up down logs ps rebuild restart test typecheck build-web verify env-check

help: ## show this help
	@printf '\nomnistor targets:\n\n'
	@grep -hE '^[a-z][a-zA-Z0-9_-]*:.*?## ' $(MAKEFILE_LIST) \
	  | sort | awk -F':.*?## ' '{printf "  \033[1m%-14s\033[0m %s\n", $$1, $$2}'
	@printf '\n'

# --- storage ---------------------------------------------------------------

init-storage: ## create /storage/omnistor (0750) + mount sentinel, verifying the partition
	@deploy/init-storage.sh

# --- stack -----------------------------------------------------------------

env-check:
	@test -f .env || { \
	  printf '\n  .env is missing. Run:\n    cp .env.example .env && chmod 600 .env\n  then fill it in.\n\n' >&2; \
	  exit 1; }

up: env-check ## build if needed and start the stack in the background
	@$(DC) up -d --build
	@$(DC) ps

down: ## stop and remove the containers (the /storage/omnistor data is untouched)
	@$(DC) down

restart: env-check ## restart the app container without rebuilding
	@$(DC) restart app

logs: ## follow logs for both containers
	@$(DC) logs -f --tail=100

ps: ## show container status and (expected empty) published ports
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

verify: ## run the isolation checks (ports, rootfs, /data, /storage, sanos)
	@deploy/verify.sh

lan-check: ## re-check just the LAN ingress (DNS, TLS, and that the app stays unreachable)
	@LAN_CHECK_ONLY=1 deploy/verify.sh
