#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# env.sh: the only way the deploy tooling reads configuration.
#
# Two sources, resolved per key in this order:
#   1. the override file, OMNISTOR_OVERRIDE_FILE (default: ./.env), a manual
#      override kept on this host. Only a NON-EMPTY value counts, so a blank
#      placeholder copied from .env.example cannot shadow a real value.
#   2. the environment of whoever runs `make`. On a deploy that is the GitHub
#      runner, which maps the repository's secrets and variables onto it (see
#      .github/workflows/deploy.yml).
#   Otherwise the key stays unset and the app's or Compose's default applies.
#
# `render` resolves that ONCE, into two files that everything downstream reads
# and nothing else does:
#   .env.compose  every key: Compose interpolation (via deploy/compose.sh)
#                 and the deploy scripts
#   .env.app      `app`-scoped keys only: the app container's env_file, so
#                 TUNNEL_TOKEN and CF_DNS_API_TOKEN never enter it
# Both are mode 0600, gitignored, and removed by `make env-clean`.
#
# Only the keys in deploy/env.keys are rendered. Anything else in the
# override file or the environment is ignored; DEV_BYPASS_EMAIL in particular
# can never reach a deployed container this way.
#
# Usage:
#   bash deploy/env.sh render   resolve the sources into the two files
#                               (a no-op with OMNISTOR_KEEP_RENDERED=1 when
#                               both already exist; the deploy job sets it)
#   bash deploy/env.sh check    refuse a rendered config that cannot work
#   . deploy/env.sh             (init-storage.sh, verify.sh, compose.sh) load
#                               the PUBLIC keys from .env.compose into plain,
#                               unexported shell variables. Secrets are never
#                               loaded, only tested for being present.
# ---------------------------------------------------------------------------

OMNISTOR_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OMNISTOR_KEYS_FILE="$OMNISTOR_ROOT/deploy/env.keys"
# Where the rendered files go. Only the tests move it (test/deploy-env.test.ts).
OMNISTOR_RENDER_DIR="${OMNISTOR_RENDER_DIR:-$OMNISTOR_ROOT}"
OMNISTOR_RENDERED="$OMNISTOR_RENDER_DIR/.env.compose"
OMNISTOR_RENDERED_APP="$OMNISTOR_RENDER_DIR/.env.app"

OMNISTOR_OVERRIDE_FILE="${OMNISTOR_OVERRIDE_FILE:-$OMNISTOR_ROOT/.env}"
# A leading ~/ is expanded here, because a GitHub variable cannot use $HOME.
# shellcheck disable=SC2088  # matching a literal ~/ on purpose
case "$OMNISTOR_OVERRIDE_FILE" in
  "~/"*) OMNISTOR_OVERRIDE_FILE="$HOME/${OMNISTOR_OVERRIDE_FILE#\~/}" ;;
esac

# Print "KEY kind scope" for every key in deploy/env.keys.
env_keys() { grep -vE '^[[:space:]]*(#|$)' "$OMNISTOR_KEYS_FILE"; }

# Print the value of KEY in FILE (the last assignment wins, as in Compose). Strips
# a CR, one pair of surrounding quotes, and a trailing ` # comment` on an
# unquoted value. Prints nothing and fails if the key is absent.
envfile_get() {
  local file="$1" key="$2" line val
  [ -f "$file" ] || return 1
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}=" "$file" | tail -n 1)" || return 1
  [ -n "$line" ] || return 1
  val="${line#*=}"
  val="${val%$'\r'}"
  case "$val" in
    \"*\"|\'*\')
      val="${val:1:${#val}-2}" ;;
    *)
      val="${val%%[[:space:]]#*}"
      val="${val%"${val##*[![:space:]]}"}" ;;
  esac
  printf '%s' "$val"
}

# True if PROFILE is listed in COMPOSE_PROFILES (comma-separated).
profile_active() {
  case ",${COMPOSE_PROFILES//[[:space:]]/}," in
    *",$1,"*) return 0 ;;
    *)        return 1 ;;
  esac
}

# True if KEY has a non-empty value in the rendered config. Safe for secrets: the
# value only ever sits in a local that dies with the function.
env_present() {
  local v
  v="$(envfile_get "$OMNISTOR_RENDERED" "$1")" || return 1
  [ -n "$v" ]
}

# --- render -----------------------------------------------------------------

env_render() {
  local key kind scope val src errs=0 tmp_all tmp_app
  local -a ignored=()

  # The deploy workflow renders once, in the only step that holds the secrets,
  # then sets this so the later `make` targets do not re-render without them.
  if [ "${OMNISTOR_KEEP_RENDERED:-}" = 1 ] && [ -f "$OMNISTOR_RENDERED" ] && [ -f "$OMNISTOR_RENDERED_APP" ]; then
    printf '  config: keeping the already rendered %s\n' "$(basename "$OMNISTOR_RENDERED")"
    return 0
  fi

  if [ -f "$OMNISTOR_OVERRIDE_FILE" ]; then
    printf '  config: overrides from %s, then the environment\n' "$OMNISTOR_OVERRIDE_FILE"
  else
    printf '  config: no override file at %s, so the environment only\n' "$OMNISTOR_OVERRIDE_FILE"
  fi

  # Written next to their destination and moved into place, so a failed render
  # never leaves a half-written file for Compose to pick up.
  tmp_all="$(mktemp "$OMNISTOR_RENDER_DIR/.env.compose.XXXXXX")" || return 1
  tmp_app="$(mktemp "$OMNISTOR_RENDER_DIR/.env.app.XXXXXX")" || { rm -f "$tmp_all"; return 1; }
  chmod 600 "$tmp_all" "$tmp_app"

  while read -r key kind scope; do
    src=""
    if val="$(envfile_get "$OMNISTOR_OVERRIDE_FILE" "$key")" && [ -n "$val" ]; then
      src="override"
    elif [ -n "${!key:-}" ]; then
      val="${!key}"
      src="environment"
    else
      continue
    fi

    # Single-quoted on output, which Compose's env-file parser takes literally:
    # no `$` interpolation can mangle a token. That form cannot carry a quote
    # or a line break, so refuse those rather than write a file that means
    # something else.
    case "$val" in
      *"'"*|*$'\n'*|*$'\r'*)
        printf '  config: %s (from %s) contains a quote or line break, which cannot be rendered\n' "$key" "$src" >&2
        errs=$((errs+1)); continue ;;
    esac

    printf "%s='%s'\n" "$key" "$val" >> "$tmp_all"
    case ",$scope," in
      *,app,*) printf "%s='%s'\n" "$key" "$val" >> "$tmp_app" ;;
    esac
    # Names and sources only; a value never reaches the log.
    printf '    %-22s %-6s from %s\n' "$key" "$kind" "$src"
  done < <(env_keys)

  # Say so when the override file holds a key that will not be passed on, so
  # an old .env line is not silently believed to still apply.
  if [ -f "$OMNISTOR_OVERRIDE_FILE" ]; then
    while IFS= read -r key; do
      env_keys | grep -qE "^${key}[[:space:]]" || ignored+=("$key")
    done < <(grep -oE '^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*=' "$OMNISTOR_OVERRIDE_FILE" \
               | sed -E 's/^[[:space:]]*(export[[:space:]]+)?//; s/=$//' | sort -u)
    if [ "${#ignored[@]}" -gt 0 ]; then
      printf '  config: ignored (not in deploy/env.keys): %s\n' "${ignored[*]}" >&2
    fi
  fi

  if [ "$errs" -gt 0 ]; then
    rm -f "$tmp_all" "$tmp_app"
    return 1
  fi
  mv -f "$tmp_all" "$OMNISTOR_RENDERED"
  mv -f "$tmp_app" "$OMNISTOR_RENDERED_APP"
}

# --- load (when sourced) ----------------------------------------------------

env_load() {
  local key kind scope
  if [ ! -f "$OMNISTOR_RENDERED" ]; then
    printf '  config: %s is missing; run `make env-render` first\n' "$OMNISTOR_RENDERED" >&2
  fi
  while read -r key kind scope; do
    [ "$kind" = public ] || continue
    printf -v "$key" '%s' "$(envfile_get "$OMNISTOR_RENDERED" "$key" || true)"
  done < <(env_keys)

  # Normalise: no trailing slash (but keep "/" itself), so string comparisons
  # against the resolved compose config are exact.
  HOST_DATA_DIR="$(_strip_slash "$HOST_DATA_DIR")"
  STORAGE_NEIGHBOUR="$(_strip_slash "$STORAGE_NEIGHBOUR")"

  # STORAGE_ROOT defaults to the directory HOST_DATA_DIR lives in: the
  # partition root the data directory must sit on, and must never be
  # mistaken for.
  if [ -z "$STORAGE_ROOT" ] && [ -n "$HOST_DATA_DIR" ]; then
    STORAGE_ROOT="$(dirname "$HOST_DATA_DIR")"
  fi
  STORAGE_ROOT="$(_strip_slash "$STORAGE_ROOT")"

  # The container uid the app runs as: the part of APP_USER before the colon.
  APP_USER="${APP_USER:-0:0}"
  # shellcheck disable=SC2034
  APP_UID="${APP_USER%%:*}"
}

_strip_slash() { local p="$1"; while [ "${#p}" -gt 1 ] && [ "${p%/}" != "$p" ]; do p="${p%/}"; done; printf '%s' "$p"; }

# Echo a problem with HOST_DATA_DIR / STORAGE_ROOT, or nothing if they are
# usable. Shared by init-storage.sh and env_check so both refuse the same
# things.
data_dir_problem() {
  if [ -z "$HOST_DATA_DIR" ]; then
    echo "HOST_DATA_DIR is not set (override file or environment). It is the host directory bind-mounted at /data, e.g. /storage/omnistor."
  elif [ "${HOST_DATA_DIR#/}" = "$HOST_DATA_DIR" ]; then
    echo "HOST_DATA_DIR must be an absolute path, got '$HOST_DATA_DIR'."
  elif [ "$HOST_DATA_DIR" = "/" ] || [ "$HOST_DATA_DIR" = "$STORAGE_ROOT" ]; then
    echo "HOST_DATA_DIR ('$HOST_DATA_DIR') must be a subdirectory, never the partition root itself."
  elif [ "${HOST_DATA_DIR#"$STORAGE_ROOT"/}" = "$HOST_DATA_DIR" ] && [ "$STORAGE_ROOT" != "/" ]; then
    echo "HOST_DATA_DIR ('$HOST_DATA_DIR') is not under STORAGE_ROOT ('$STORAGE_ROOT')."
  fi
}

# --- check ------------------------------------------------------------------

# `make env-check`: refuse to start a stack whose config cannot work, scoped to
# the profiles actually selected. Compose cannot do the per-profile part
# itself; see the comment on the profiled services in docker-compose.yml.
env_check() {
  local errs=0 p profiles=()
  err()  { printf '  env-check: %s\n' "$*" >&2; errs=$((errs+1)); }
  warn() { printf '  env-check: warning: %s\n' "$*" >&2; }

  if [ ! -f "$OMNISTOR_RENDERED" ]; then
    printf '\n  No rendered config. Run `make env-render` (make env-check does it for you).\n\n' >&2
    return 1
  fi

  p="$(data_dir_problem)"; [ -z "$p" ] || err "$p"

  # The app refuses to start without these in production. Catching them here
  # leaves the running container in place instead of replacing it with one
  # that crash-loops.
  env_present CF_ACCESS_TEAM_DOMAIN || err "CF_ACCESS_TEAM_DOMAIN is not set"
  env_present CF_ACCESS_AUD         || err "CF_ACCESS_AUD is not set"
  env_present ALLOWED_EMAILS        || err "ALLOWED_EMAILS is not set"
  env_present PUBLIC_BASE_URL       || err "PUBLIC_BASE_URL is not set (share links would point at 127.0.0.1)"

  # A typo here ("lans") would otherwise start the app with no ingress and
  # say nothing. Spaces are refused rather than trimmed, so this script and
  # Compose cannot disagree about which profiles are on.
  case "$COMPOSE_PROFILES" in
    *[[:space:]]*) err "COMPOSE_PROFILES='$COMPOSE_PROFILES' contains whitespace; use e.g. tunnel,lan" ;;
  esac
  IFS=',' read -r -a profiles <<< "${COMPOSE_PROFILES//[[:space:]]/}"
  for p in "${profiles[@]}"; do
    case "$p" in
      tunnel|lan|'') ;;
      *) err "unknown profile '$p' in COMPOSE_PROFILES (known: tunnel, lan)" ;;
    esac
  done

  if profile_active tunnel; then
    env_present TUNNEL_TOKEN || err "the tunnel profile is active but TUNNEL_TOKEN is empty"
  fi

  if profile_active lan; then
    [ -n "$LAN_HOSTNAME" ] || err "the lan profile is active but LAN_HOSTNAME is empty"
    env_present CF_DNS_API_TOKEN || err "the lan profile is active but CF_DNS_API_TOKEN is empty"
    case "$LAN_BIND_IP" in
      '')                err "the lan profile is active but LAN_BIND_IP is empty (compose would fall back to 127.0.0.1)" ;;
      0.0.0.0|::|'[::]') err "LAN_BIND_IP=$LAN_BIND_IP binds every interface; set the server's one LAN address" ;;
    esac
  else
    # The app derives LAN_BASE_URL from LAN_HOSTNAME and would advertise a
    # LAN path, and offer to enrol devices for it, that nothing serves.
    [ -z "$LAN_HOSTNAME" ] || err "LAN_HOSTNAME is set but 'lan' is not in COMPOSE_PROFILES: either add it, or unset LAN_HOSTNAME"
    [ -z "$LAN_BASE_URL" ] || err "LAN_BASE_URL is set but 'lan' is not in COMPOSE_PROFILES"
  fi

  if ! profile_active tunnel && ! profile_active lan; then
    warn "COMPOSE_PROFILES selects no ingress; the app will run but nothing can reach it"
  fi

  [ "$errs" -eq 0 ]
}

# --- entry point ------------------------------------------------------------

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    render) env_render ;;
    check)  env_load && env_check ;;
    *)      printf 'usage: bash deploy/env.sh render|check   (or source it)\n' >&2; exit 2 ;;
  esac
else
  env_load
fi
