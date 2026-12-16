#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# compose.sh: `docker compose`, pointed at the rendered config and nothing
# else. The Makefile and verify.sh call this instead of `docker compose`.
#
# Compose ranks a variable in the caller's shell ABOVE its --env-file. On a
# deploy, the runner's environment would then beat a manual override in .env
# for every interpolated key. That is the opposite of the precedence
# deploy/env.sh renders. So every key from deploy/env.keys is removed from the
# environment first, and .env.compose is the single source Compose sees.
# COMPOSE_PROFILES is passed explicitly, so it does not depend on Compose reading
# COMPOSE_* keys out of an --env-file.
# ---------------------------------------------------------------------------
set -euo pipefail

# shellcheck source=deploy/env.sh
. "$(dirname "$0")/env.sh"
cd "$OMNISTOR_ROOT"

if [ ! -f "$OMNISTOR_RENDERED" ] || [ ! -f "$OMNISTOR_RENDERED_APP" ]; then
  printf '  compose: no rendered config; run `make env-render` first\n' >&2
  exit 1
fi

unset_args=()
while read -r key _; do unset_args+=(-u "$key"); done < <(env_keys)

exec env "${unset_args[@]}" COMPOSE_PROFILES="$COMPOSE_PROFILES" \
  docker compose --env-file "$OMNISTOR_RENDERED" "$@"
