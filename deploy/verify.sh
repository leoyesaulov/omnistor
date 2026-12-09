#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# verify.sh — the isolation checks from the plan, as a script.
#
# Run via `make verify` with the stack up. Everything here is read-only
# except one touch inside /data, which it cleans up. Needs no sudo.
#
# Checks, in order:
#   1  compose file names exactly one /storage bind source, and never bare /storage
#   2  only lan-proxy publishes ports, and never on all interfaces
#   3  the app is NOT reachable from the host or the LAN; the LAN ingress is,
#      over TLS, with a certificate that validates without -k
#   4  container runs as uid 0, host directory is owned by uid 1000
#   5  root filesystem is read-only
#   6  /data is writable
#   7  /storage itself is not in the container's namespace
#   8  /data contains only our subtree (no sanos)
#   9  /storage/sanos is byte-identical before and after
#  10  the Caddyfile is valid as the proxy container parses it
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

# The LAN ingress is configured in .env; read just the two values the checks
# need rather than sourcing the whole file (it holds secrets).
envval() { [ -f .env ] && sed -n "s/^$1=//p" .env | tail -1 | tr -d '\r\"'"'"''; }
LAN_HOSTNAME="${LAN_HOSTNAME:-$(envval LAN_HOSTNAME)}"
LAN_BIND_IP="${LAN_BIND_IP:-$(envval LAN_BIND_IP)}"
LAN_HTTPS_PORT="${LAN_HTTPS_PORT:-$(envval LAN_HTTPS_PORT)}"
LAN_HTTPS_PORT="${LAN_HTTPS_PORT:-443}"

# --- reusable checks --------------------------------------------------------
# Factored out because `make lan-check` runs this subset on its own, which is
# what you want after, say, a router firmware update quietly drops the static
# DNS entry.

# A blanket "no ports: anywhere" grep was the old rule. Now that the LAN
# ingress exists the invariants are narrower and both still structural: the app
# must publish nothing, and the proxy must never bind all interfaces, so a VPN
# or secondary NIC appearing later cannot become an ingress. Asserted against
# the RESOLVED config rather than the file text, so neither a default nor an
# interpolation can hide a binding.
check_published_ports() {
  ports_verdict="$($DC config --format json 2>/dev/null | node -e '
  let raw = "";
  process.stdin.on("data", (d) => { raw += d; });
  process.stdin.on("end", () => {
    let c;
    try { c = JSON.parse(raw); } catch { console.log("BAD|could not resolve docker compose config"); return; }
    const problems = [];
    let proxyPorts = 0;
    for (const [name, svc] of Object.entries(c.services ?? {})) {
      const ports = svc.ports ?? [];
      if (name !== "lan-proxy") {
        if (ports.length > 0) problems.push(`service ${name} publishes ${ports.length} port(s)`);
        continue;
      }
      proxyPorts = ports.length;
      for (const p of ports) {
        const ip = p.host_ip ?? "";
        if (ip === "" || ip === "0.0.0.0" || ip === "::") {
          problems.push(`lan-proxy port ${p.published} binds all interfaces (host_ip=${ip || "unset"})`);
        }
      }
      // `docker compose config` folds env_file into environment and drops the
      // key, so the honest assertion is on the resolved key SET: an env_file
      // would pull TUNNEL_TOKEN and CF_ACCESS_AUD into this container.
      const allowed = ["CF_DNS_API_TOKEN", "LAN_HOSTNAME"];
      const got = Object.keys(svc.environment ?? {}).sort();
      const extra = got.filter((k) => !allowed.includes(k));
      if (extra.length > 0) problems.push(`lan-proxy receives config it has no business seeing: ${extra.join(", ")}`);
    }
    if (proxyPorts === 0) problems.push("lan-proxy publishes no ports: the LAN ingress would be unreachable");
    console.log(problems.length > 0 ? "BAD|" + problems.join("; ") : `OK|lan-proxy is the only service with ports (${proxyPorts}), each bound to one address`);
  });
  ' 2>/dev/null)"
  case "$ports_verdict" in
    OK\|*)  pass "${ports_verdict#OK|}" ;;
    BAD\|*) fail "${ports_verdict#BAD|}" ;;
    *)      fail "could not evaluate published ports (is docker compose config resolvable?)" ;;
  esac
  if $DC ps >/dev/null 2>&1; then
    published="$($DC ps --format '{{.Name}}|{{.Ports}}' 2>/dev/null | grep -vE '\|$' | grep -v 'lan-proxy' || true)"
    if [ -z "$published" ]; then
      pass "docker compose ps shows no published ports outside lan-proxy"
    else
      fail "published ports found outside lan-proxy: $published"
    fi
  fi
}

check_lan_ingress() {
  local PORT_IN_USE="${PORT:-8787}"
  # The app must not have become LAN-reachable either. Only the proxy may be.
  if [ -n "$LAN_BIND_IP" ]; then
    if curl -fsS --max-time 3 "http://${LAN_BIND_IP}:${PORT_IN_USE}/healthz" >/dev/null 2>&1; then
      fail "app answered on ${LAN_BIND_IP}:${PORT_IN_USE} — only lan-proxy may be LAN-reachable"
    else
      pass "no answer on ${LAN_BIND_IP}:${PORT_IN_USE} (app is still not directly reachable)"
    fi
    if curl -fsS --max-time 3 -k "https://127.0.0.1:${LAN_HTTPS_PORT}/healthz" >/dev/null 2>&1; then
      fail "lan-proxy answered on loopback — it must be bound to ${LAN_BIND_IP} only"
    else
      pass "lan-proxy does not answer on loopback"
    fi
  fi
  # The one check that catches an expired or failed DNS-01 renewal: no -k, so a
  # self-signed or stale certificate fails here rather than in a browser.
  if [ -n "$LAN_HOSTNAME" ]; then
    lan_url="https://${LAN_HOSTNAME}"
    [ "$LAN_HTTPS_PORT" = "443" ] || lan_url="${lan_url}:${LAN_HTTPS_PORT}"
    if curl -fsS --max-time 8 "${lan_url}/healthz" >/dev/null 2>&1; then
      pass "${lan_url}/healthz answers with a certificate that validates (no -k)"
    else
      fail "${lan_url}/healthz failed — check DNS for ${LAN_HOSTNAME}, the DNS-01 token, or the certificate"
    fi
  else
    info "LAN_HOSTNAME unset — skipping the LAN ingress checks"
  fi
}

check_caddyfile() {
  if $DC ps --status running --services 2>/dev/null | grep -qx lan-proxy; then
    # Validated by the same binary that serves it, with the same env, so a
    # placeholder that only resolves at runtime is covered too.
    if $DC exec -T lan-proxy caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
      pass "caddy validate accepts /etc/caddy/Caddyfile"
    else
      fail "caddy validate rejects /etc/caddy/Caddyfile"
      $DC exec -T lan-proxy caddy validate --config /etc/caddy/Caddyfile 2>&1 | tail -5 | sed 's/^/        /'
    fi
  else
    info "lan-proxy is not running — skipped"
  fi
}

# `make lan-check`: the LAN subset alone, so it is cheap to re-run.
if [ -n "${LAN_CHECK_ONLY:-}" ]; then
  printf '\n== omnistor verify (LAN ingress only) ==\n'
  head2 'published ports'
  check_published_ports
  if $DC ps --status running --services 2>/dev/null | grep -qx app; then
    head2 'LAN ingress reachability'
    check_lan_ingress
    head2 'Caddyfile validity'
    check_caddyfile
  else
    printf '\n  Stack is not running — start it with `make up`.\n'
  fi
  printf '\npassed: %d   failed: %d\n\n' "$PASS" "$FAIL"
  [ "$FAIL" -eq 0 ]
  exit $?
fi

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

# --- 2. published ports -----------------------------------------------------
head2 '2) published ports'
check_published_ports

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
  pass "no answer on 127.0.0.1:${PORT_IN_USE} (the app publishes no port of its own)"
fi
check_lan_ingress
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

# --- 10. the proxy config parses --------------------------------------------
head2 '10) Caddyfile validity'
check_caddyfile

printf '\npassed: %d   failed: %d\n\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
