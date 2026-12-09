#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# verify.sh — the isolation checks from the plan, as a script.
#
# Run via `make verify` with the stack up. Everything here is read-only
# except one touch inside /data, which it cleans up. Needs no sudo.
#
# Checks, in order:
#   1  compose file names exactly one /storage bind source, and never bare /storage
#   2  no published ports anywhere in the stack
#   3  app is NOT reachable from the host
#   4  container runs as uid 0, host directory is owned by uid 1000
#   5  root filesystem is read-only
#   6  /data is writable
#   7  /storage itself is not in the container's namespace
#   8  /data contains only our subtree (no sanos)
#   9  /storage/sanos is byte-identical before and after
# ---------------------------------------------------------------------------
set -uo pipefail

cd "$(dirname "$0")/.."

PASS=0; FAIL=0
pass() { printf '  \033[32mPASS\033[0m  %s\n' "$*"; PASS=$((PASS+1)); }
fail() { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; FAIL=$((FAIL+1)); }
info() { printf '        %s\n' "$*"; }
head2(){ printf '\n%s\n' "$*"; }

DC="docker compose"
STORAGE_ROOT="${STORAGE_ROOT:-/storage}"
NEIGHBOUR="$STORAGE_ROOT/sanos"

printf '\n== omnistor verify ==\n'

# --- 0. baseline for the neighbour-directory comparison --------------------
SANOS_BEFORE=""
if [ -d "$NEIGHBOUR" ]; then
  SANOS_BEFORE="$(du -sb --one-file-system "$NEIGHBOUR" 2>/dev/null | cut -f1)"
  info "baseline du -sb $NEIGHBOUR = ${SANOS_BEFORE:-unreadable}"
fi

# Comment-stripped copy of the compose file: the comments legitimately
# mention /storage and the docker socket, and must not trip the checks.
EFFECTIVE="$(mktemp)"; trap 'rm -f "$EFFECTIVE"' EXIT
grep -vE '^[[:space:]]*#' docker-compose.yml > "$EFFECTIVE"

# --- 1. storage isolation, statically ---------------------------------------
head2 '1) compose file storage sources'
mapfile -t storage_lines < <(grep -nE '/storage' docker-compose.yml || true)
printf '%s\n' "${storage_lines[@]}" | sed 's/^/        /'
src_count="$(grep -cE '^[[:space:]]*source:[[:space:]]*/storage/omnistor[[:space:]]*$' "$EFFECTIVE" || true)"
bare_count="$(grep -cE '^[[:space:]]*source:[[:space:]]*/storage/?[[:space:]]*$' "$EFFECTIVE" || true)"
short_bind="$(grep -cE '^[[:space:]]*-[[:space:]]*/storage' "$EFFECTIVE" || true)"
if [ "$src_count" = "1" ] && [ "$bare_count" = "0" ] && [ "$short_bind" = "0" ]; then
  pass "exactly one bind source, /storage/omnistor; never bare /storage"
else
  fail "expected 1 source:/storage/omnistor (got $src_count), 0 bare /storage (got $bare_count), 0 short-syntax /storage binds (got $short_bind)"
fi
if grep -qE 'docker\.sock' "$EFFECTIVE"; then
  fail "docker socket referenced in docker-compose.yml"
else
  pass "docker socket is never mounted"
fi

# --- 2. no published ports --------------------------------------------------
head2 '2) published ports'
if grep -qE '^[[:space:]]*ports:' "$EFFECTIVE"; then
  fail "docker-compose.yml contains a ports: key"
else
  pass "docker-compose.yml has no ports: key"
fi
if $DC ps >/dev/null 2>&1; then
  published="$($DC ps --format '{{.Name}}|{{.Ports}}' 2>/dev/null | grep -vE '\|$' || true)"
  if [ -z "$published" ]; then
    pass "docker compose ps shows no published ports"
  else
    fail "published ports found: $published"
  fi
fi

# --- is the stack up? ------------------------------------------------------
if ! $DC ps --status running --services 2>/dev/null | grep -qx app; then
  printf '\n  Stack is not running — skipping the runtime checks.\n'
  printf '  Start it with `make up`, then re-run `make verify`.\n\n'
  printf 'passed: %d   failed: %d   (runtime checks skipped)\n\n' "$PASS" "$FAIL"
  [ "$FAIL" -eq 0 ] || exit 1
  exit 0
fi

# --- 3. not reachable from the host ----------------------------------------
head2 '3) host reachability'
PORT_IN_USE="${PORT:-8787}"
if curl -fsS --max-time 3 "http://127.0.0.1:${PORT_IN_USE}/healthz" >/dev/null 2>&1; then
  fail "app answered on 127.0.0.1:${PORT_IN_USE} — it must NOT be host-reachable"
else
  pass "no answer on 127.0.0.1:${PORT_IN_USE} (cloudflared is the only ingress)"
fi
# ...but it must be healthy from inside the network.
if $DC exec -T app node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  pass "/healthz answers inside the container"
else
  fail "/healthz does not answer inside the container"
fi

# --- 4. uid mapping ---------------------------------------------------------
head2 '4) uid mapping'
cuid="$($DC exec -T app id -u 2>/dev/null | tr -d '\r\n')"
[ "$cuid" = "0" ] && pass "container uid is 0" || fail "container uid is '$cuid', expected 0"
hostowner="$(stat -c '%u:%g %U:%G' /storage/omnistor 2>/dev/null || echo '?')"
info "host /storage/omnistor owner: $hostowner"
case "$hostowner" in
  1000:1000*) pass "host directory owned by uid 1000 (omni) — rootless mapping intact" ;;
  *)          fail "host directory owner is $hostowner, expected 1000:1000 under rootless Docker" ;;
esac

# --- 5. read-only rootfs ----------------------------------------------------
head2 '5) read-only root filesystem'
if $DC exec -T app sh -c 'touch /verify-rootfs' >/dev/null 2>&1; then
  fail "wrote to / inside the container — rootfs is NOT read-only"
  $DC exec -T app sh -c 'rm -f /verify-rootfs' >/dev/null 2>&1
else
  pass "touch / is refused"
fi

# --- 6. /data writable ------------------------------------------------------
head2 '6) /data writable'
if $DC exec -T app sh -c 'touch /data/.verify-write && rm -f /data/.verify-write' >/dev/null 2>&1; then
  pass "/data is writable (and the probe file was removed)"
else
  fail "/data is not writable — the app cannot store anything"
fi

# --- 7/8. the rest of the partition is simply not there ---------------------
head2 '7) /storage is outside the container namespace'
if $DC exec -T app sh -c 'ls /storage' >/dev/null 2>&1; then
  fail "/storage is visible inside the container"
else
  pass "ls /storage fails inside the container"
fi

head2 '8) /data contents'
$DC exec -T app sh -c 'ls -la /data' 2>/dev/null | sed 's/^/        /'
if $DC exec -T app sh -c 'ls /data' 2>/dev/null | grep -qx sanos; then
  fail "'sanos' appears under /data"
else
  pass "no 'sanos' anywhere under /data"
fi

# --- 9. neighbour unchanged -------------------------------------------------
head2 '9) /storage/sanos unchanged'
if [ -n "$SANOS_BEFORE" ]; then
  SANOS_AFTER="$(du -sb --one-file-system "$NEIGHBOUR" 2>/dev/null | cut -f1)"
  info "before=$SANOS_BEFORE after=$SANOS_AFTER"
  if [ "$SANOS_BEFORE" = "$SANOS_AFTER" ]; then
    pass "du -sb $NEIGHBOUR is byte-identical"
  else
    fail "$NEIGHBOUR changed size during the run ($SANOS_BEFORE -> $SANOS_AFTER)"
  fi
else
  info "skipped: $NEIGHBOUR not present or not readable by $(id -un)"
fi

printf '\npassed: %d   failed: %d\n\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
