#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# env.sh — the deploy scripts' one way of reading .env.
#
# Sourced by init-storage.sh and verify.sh; run as `bash deploy/env.sh check`
# by `make env-check`.
#
# .env holds bearer credentials (TUNNEL_TOKEN, CF_DNS_API_TOKEN), so it is
# NEVER sourced: `source .env` would put every secret into this shell and,
# through it, into the environment of every child process. Instead the
# specific public keys below are grepped out one by one. The secrets are
# only ever tested for being non-empty (env_secret_present) — their values
# are not stored anywhere.
#
# Precedence matches Docker Compose's own interpolation: a variable already
# set in the environment wins over .env, even when it is set to the empty
# string, so `EXPECTED_STORAGE_UUID= make init-storage` really does skip the
# UUID check.
# ---------------------------------------------------------------------------

# The only keys read from .env. Add to this list deliberately, and never a
# secret.
OMNISTOR_ENV_KEYS=(
  HOST_DATA_DIR STORAGE_ROOT EXPECTED_STORAGE_UUID STORAGE_NEIGHBOUR
  APP_USER COMPOSE_PROFILES PORT
  LAN_HOSTNAME LAN_BIND_IP LAN_HTTPS_PORT LAN_BASE_URL
)

# Path to .env, relative to the repo root (this file lives in deploy/).
OMNISTOR_ENV_FILE="${OMNISTOR_ENV_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.env}"

# Print the value of KEY in .env (last assignment wins, as in Compose), with
# CR, a trailing ` # comment` on an unquoted value, and one pair of
# surrounding quotes stripped. Prints nothing and fails if the key is absent.
envfile_get() {
  local key="$1" line val
  [ -f "$OMNISTOR_ENV_FILE" ] || return 1
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}=" "$OMNISTOR_ENV_FILE" | tail -n 1)" || return 1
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

# True if KEY is non-empty in the environment or in .env. For secrets: the
# value goes into a local and dies with the function.
env_secret_present() {
  local key="$1" v
  if [ -n "${!key+x}" ]; then
    [ -n "${!key}" ]
    return
  fi
  v="$(envfile_get "$key")" || return 1
  [ -n "$v" ]
}

# True if PROFILE is listed in COMPOSE_PROFILES (comma-separated, spaces
# tolerated).
profile_active() {
  case ",${COMPOSE_PROFILES//[[:space:]]/}," in
    *",$1,"*) return 0 ;;
    *)        return 1 ;;
  esac
}

# Load the public keys: environment first, .env second. Plain shell variables,
# deliberately not exported.
for _k in "${OMNISTOR_ENV_KEYS[@]}"; do
  if [ -z "${!_k+x}" ]; then
    _v="$(envfile_get "$_k" || true)"
    printf -v "$_k" '%s' "$_v"
  fi
done
unset _k _v

# Normalise: no trailing slash (but keep "/" itself), so string comparisons
# against the resolved compose config are exact.
_strip_slash() { local p="$1"; while [ "${#p}" -gt 1 ] && [ "${p%/}" != "$p" ]; do p="${p%/}"; done; printf '%s' "$p"; }
HOST_DATA_DIR="$(_strip_slash "$HOST_DATA_DIR")"
STORAGE_NEIGHBOUR="$(_strip_slash "$STORAGE_NEIGHBOUR")"

# STORAGE_ROOT defaults to the directory HOST_DATA_DIR lives in: the partition
# root the data directory must sit on, and must never be mistaken for.
if [ -z "$STORAGE_ROOT" ] && [ -n "$HOST_DATA_DIR" ]; then
  STORAGE_ROOT="$(dirname "$HOST_DATA_DIR")"
fi
STORAGE_ROOT="$(_strip_slash "$STORAGE_ROOT")"

# The container uid the app runs as: the part of APP_USER before the colon.
# (Used by the scripts that source this file.)
APP_USER="${APP_USER:-0:0}"
# shellcheck disable=SC2034
APP_UID="${APP_USER%%:*}"

# Echo a problem with HOST_DATA_DIR / STORAGE_ROOT, or nothing if they are
# usable. Shared by init-storage.sh and env_check so both refuse the same
# things.
data_dir_problem() {
  if [ -z "$HOST_DATA_DIR" ]; then
    echo "HOST_DATA_DIR is not set (in .env or the environment). It is the host directory bind-mounted at /data, e.g. /storage/omnistor."
  elif [ "${HOST_DATA_DIR#/}" = "$HOST_DATA_DIR" ]; then
    echo "HOST_DATA_DIR must be an absolute path, got '$HOST_DATA_DIR'."
  elif [ "$HOST_DATA_DIR" = "/" ] || [ "$HOST_DATA_DIR" = "$STORAGE_ROOT" ]; then
    echo "HOST_DATA_DIR ('$HOST_DATA_DIR') must be a subdirectory, never the partition root itself."
  elif [ "${HOST_DATA_DIR#"$STORAGE_ROOT"/}" = "$HOST_DATA_DIR" ] && [ "$STORAGE_ROOT" != "/" ]; then
    echo "HOST_DATA_DIR ('$HOST_DATA_DIR') is not under STORAGE_ROOT ('$STORAGE_ROOT')."
  fi
}

# `make env-check`: refuse to start a stack whose .env cannot work, scoped to
# the profiles actually selected. Compose cannot do this itself — see the
# comment on the profiled services in docker-compose.yml.
env_check() {
  local errs=0 p profiles=()
  err()  { printf '  env-check: %s\n' "$*" >&2; errs=$((errs+1)); }
  warn() { printf '  env-check: warning: %s\n' "$*" >&2; }

  if [ ! -f "$OMNISTOR_ENV_FILE" ]; then
    printf '\n  .env is missing. Run:\n    cp .env.example .env && chmod 600 .env\n  then fill it in.\n\n' >&2
    return 1
  fi

  p="$(data_dir_problem)"; [ -z "$p" ] || err "$p"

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
    env_secret_present TUNNEL_TOKEN || err "the tunnel profile is active but TUNNEL_TOKEN is empty"
  fi

  if profile_active lan; then
    [ -n "$LAN_HOSTNAME" ] || err "the lan profile is active but LAN_HOSTNAME is empty"
    env_secret_present CF_DNS_API_TOKEN || err "the lan profile is active but CF_DNS_API_TOKEN is empty"
    case "$LAN_BIND_IP" in
      '')                err "the lan profile is active but LAN_BIND_IP is empty (compose would fall back to 127.0.0.1)" ;;
      0.0.0.0|::|'[::]') err "LAN_BIND_IP=$LAN_BIND_IP binds every interface; set the server's one LAN address" ;;
    esac
  else
    # The app derives LAN_BASE_URL from LAN_HOSTNAME and would advertise a
    # LAN path — and offer to enrol devices for it — that nothing serves.
    [ -z "$LAN_HOSTNAME" ] || err "LAN_HOSTNAME is set but 'lan' is not in COMPOSE_PROFILES: either add it, or empty LAN_HOSTNAME"
    [ -z "$LAN_BASE_URL" ] || err "LAN_BASE_URL is set but 'lan' is not in COMPOSE_PROFILES"
  fi

  if ! profile_active tunnel && ! profile_active lan; then
    warn "COMPOSE_PROFILES selects no ingress; the app will run but nothing can reach it"
  fi

  [ "$errs" -eq 0 ]
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    check) env_check ;;
    *)     printf 'usage: bash deploy/env.sh check   (or source it)\n' >&2; exit 2 ;;
  esac
fi
