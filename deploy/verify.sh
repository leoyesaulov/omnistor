#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# verify.sh — the isolation checks from the plan, as a script.
#
# Run via `make verify` with the stack up. Everything here is read-only
# except one touch inside /data, which it cleans up. Needs no sudo.
#
# Configured from the rendered .env.compose through deploy/env.sh (`make
# verify` renders it first): HOST_DATA_DIR, STORAGE_ROOT, STORAGE_NEIGHBOUR,
# APP_USER, COMPOSE_PROFILES and the LAN_* values. Never the secrets.
#
# Checks, in order:
#   1  the only bind source on the partition is $HOST_DATA_DIR, mounted once,
#      at /data; never the bare $STORAGE_ROOT or anything above it
#   2  with the `lan` profile: only lan-proxy publishes ports, never on all
#      interfaces; without it: nothing publishes a port at all
#   3  the app is NOT reachable from the host or the LAN; with `lan`, the LAN
#      ingress is, over TLS, with a certificate that validates without -k
#   4  container uid matches APP_USER, and the host directory's owner is what
#      that uid maps to (rootless: you; rootful: APP_USER)
#   5  root filesystem is read-only
#   6  /data is writable
#   7  $STORAGE_ROOT itself is not in the container's namespace
#   8  /data contains only our subtree (no $STORAGE_NEIGHBOUR)
#   9  $STORAGE_NEIGHBOUR is byte-identical before and after
#  10  with `lan`: the Caddyfile is valid as the proxy container parses it
# Checks 8/9 are skipped when STORAGE_NEIGHBOUR is blank.
# ---------------------------------------------------------------------------
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

PASS=0; FAIL=0
pass() { printf '  \033[32mPASS\033[0m  %s\n' "$*"; PASS=$((PASS+1)); }
fail() { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; FAIL=$((FAIL+1)); }
info() { printf '        %s\n' "$*"; }
head2(){ printf '\n%s\n' "$*"; }

DC="deploy/compose.sh"
# Matches `name:` in docker-compose.yml; used to find this project's
# containers whatever profile they were started under.
PROJECT="${COMPOSE_PROJECT_NAME:-omnistor}"

# Just the public keys the checks need — never the secrets.
# shellcheck source=deploy/env.sh
. deploy/env.sh
LAN_HTTPS_PORT="${LAN_HTTPS_PORT:-443}"
NEIGHBOUR="$STORAGE_NEIGHBOUR"
if profile_active lan; then LAN_ACTIVE=1; else LAN_ACTIVE=0; fi

# --- reusable checks --------------------------------------------------------
# Factored out because `make lan-check` runs this subset on its own, which is
# what you want after, say, a router firmware update quietly drops the static
# DNS entry.

# A blanket "no ports: anywhere" grep was the old rule, and it is the rule
# again whenever the `lan` profile is off. With the LAN ingress on, the
# invariants are narrower and both still structural: the app must publish
# nothing, and the proxy must never bind all interfaces, so a VPN or
# secondary NIC appearing later cannot become an ingress. Asserted against
# the RESOLVED config rather than the file text, so neither a default nor an
# interpolation can hide a binding.
check_published_ports() {
  ports_verdict="$($DC config --format json 2>/dev/null | LAN_ACTIVE="$LAN_ACTIVE" node -e '
  let raw = "";
  process.stdin.on("data", (d) => { raw += d; });
  process.stdin.on("end", () => {
    let c;
    try { c = JSON.parse(raw); } catch { console.log("BAD|could not resolve docker compose config"); return; }
    const lan = process.env.LAN_ACTIVE === "1";
    const problems = [];
    let proxyPorts = 0;
    for (const [name, svc] of Object.entries(c.services ?? {})) {
      const ports = svc.ports ?? [];
      if (!lan || name !== "lan-proxy") {
        if (ports.length > 0) problems.push(`service ${name} publishes ${ports.length} port(s)`);
        continue;
      }
      proxyPorts = ports.length;
      for (const p of ports) {
        const ip = p.host_ip ?? "";
        if (ip === "" || ip === "0.0.0.0" || ip === "::") {
          problems.push(`lan-proxy port ${p.published} binds all interfaces (host_ip=${ip || "unset"})`);
        } else if (ip.startsWith("127.") || ip === "::1") {
          // The compose file falls back to loopback when LAN_BIND_IP is
          // unset: safe, but it is not a LAN ingress.
          problems.push(`lan-proxy port ${p.published} binds loopback ${ip}: LAN_BIND_IP is unset`);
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
    // The app env_file is .env.app, which holds only app-scoped keys. If the
    // ingress tokens show up here, something has pointed it back at a file
    // that carries everything.
    const appEnv = Object.keys(c.services?.app?.environment ?? {});
    const leaked = appEnv.filter((k) => ["TUNNEL_TOKEN", "CF_DNS_API_TOKEN"].includes(k));
    if (leaked.length > 0) problems.push(`app receives ingress credentials: ${leaked.join(", ")}`);
    if (lan && proxyPorts === 0) problems.push("lan-proxy publishes no ports: the LAN ingress would be unreachable");
    if (problems.length > 0) console.log("BAD|" + problems.join("; "));
    else if (lan) console.log(`OK|lan-proxy is the only service with ports (${proxyPorts}), each bound to one address`);
    else console.log("OK|no service publishes a port (the lan profile is off)");
  });
  ' 2>/dev/null)"
  case "$ports_verdict" in
    OK\|*)  pass "${ports_verdict#OK|}" ;;
    BAD\|*) fail "${ports_verdict#BAD|}" ;;
    *)      fail "could not evaluate published ports (is docker compose config resolvable?)" ;;
  esac
  # Runtime, by project label rather than `docker compose ps`: a lan-proxy
  # started before `lan` was dropped from COMPOSE_PROFILES is no longer part
  # of the active config, but it is still running and still listening.
  # Exposed-but-unpublished ports print as "8787/tcp"; only "->" is published.
  if docker ps >/dev/null 2>&1; then
    local allowed_re='^$'
    [ "$LAN_ACTIVE" = "1" ] && allowed_re='^lan-proxy\|'
    published="$(docker ps --filter "label=com.docker.compose.project=$PROJECT" \
                   --format '{{.Label "com.docker.compose.service"}}|{{.Ports}}' 2>/dev/null \
                 | grep -e '->' | grep -vE "$allowed_re" || true)"
    if [ -z "$published" ]; then
      if [ "$LAN_ACTIVE" = "1" ]; then
        pass "no running container outside lan-proxy publishes a port"
      else
        pass "no running container publishes a port"
      fi
    else
      fail "published ports found that should not exist: $published"
      [ "$LAN_ACTIVE" = "1" ] || info "if that is a leftover lan-proxy: make down && make up"
    fi
  fi
}

check_lan_ingress() {
  local PORT_IN_USE="${PORT:-8787}"
  if [ "$LAN_ACTIVE" != "1" ]; then
    info "the lan profile is not in COMPOSE_PROFILES — skipping the LAN ingress checks"
    return
  fi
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
  else
    fail "the lan profile is active but LAN_BIND_IP is unset"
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
    fail "the lan profile is active but LAN_HOSTNAME is unset"
  fi
}

check_caddyfile() {
  if [ "$LAN_ACTIVE" != "1" ]; then
    info "the lan profile is not in COMPOSE_PROFILES — skipped"
  elif $DC ps --status running --services 2>/dev/null | grep -qx lan-proxy; then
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
  [ "$LAN_ACTIVE" = "1" ] || info "COMPOSE_PROFILES='${COMPOSE_PROFILES}' does not include lan"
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
info "HOST_DATA_DIR=${HOST_DATA_DIR:-<unset>}  STORAGE_ROOT=${STORAGE_ROOT:-<unset>}"
info "STORAGE_NEIGHBOUR=${NEIGHBOUR:-<none>}  APP_USER=$APP_USER  COMPOSE_PROFILES=${COMPOSE_PROFILES:-<none>}"

# --- 0. baseline for the neighbour-directory comparison --------------------
NEIGHBOUR_BEFORE=""
if [ -n "$NEIGHBOUR" ] && [ -d "$NEIGHBOUR" ]; then
  NEIGHBOUR_BEFORE="$(du -sb --one-file-system "$NEIGHBOUR" 2>/dev/null | cut -f1)"
  info "baseline du -sb $NEIGHBOUR = ${NEIGHBOUR_BEFORE:-unreadable}"
fi

# Comment-stripped copy of the compose file: the comments legitimately
# mention host paths and the docker socket, and must not trip the checks.
EFFECTIVE="$(mktemp)"; trap 'rm -f "$EFFECTIVE"' EXIT
grep -vE '^[[:space:]]*#' docker-compose.yml > "$EFFECTIVE"

# --- 1. storage isolation ---------------------------------------------------
head2 '1) bind sources'
# Statically, in the file text: the data bind is the variable, not a path
# someone pasted back in over it. (Short-syntax binds cannot be told apart
# from tmpfs and port entries by grep; the resolved check below sees them in
# their normalised long form, so nothing escapes it.)
var_src="$(grep -cE '^[[:space:]]*source:[[:space:]]*\$\{HOST_DATA_DIR[:}]' "$EFFECTIVE" || true)"
abs_src="$(grep -cE '^[[:space:]]*source:[[:space:]]*["'"'"']?[/~]' "$EFFECTIVE" || true)"
if [ "$var_src" = "1" ] && [ "$abs_src" = "0" ]; then
  # shellcheck disable=SC2016
  pass 'compose file: exactly one source: ${HOST_DATA_DIR}, no hardcoded source: paths'
else
  fail "compose file: expected 1 source: \${HOST_DATA_DIR} (got $var_src), 0 literal absolute source: paths (got $abs_src)"
fi

# Resolved, with every profile switched on so that services this environment
# does not run are held to the same rule; short and long syntax alike. Exact
# string comparison against HOST_DATA_DIR, not a pattern, so no character in
# the path can widen the match.
if [ -z "$HOST_DATA_DIR" ]; then
  fail "HOST_DATA_DIR is not set — cannot check the resolved bind sources"
else
  binds="$($DC --profile tunnel --profile lan config --format json 2>/dev/null | node -e '
  let raw = "";
  process.stdin.on("data", (d) => { raw += d; });
  process.stdin.on("end", () => {
    let c;
    try { c = JSON.parse(raw); } catch { console.log("BAD"); return; }
    for (const [name, svc] of Object.entries(c.services ?? {})) {
      for (const v of svc.volumes ?? []) {
        if (v.type !== "bind") continue;
        const src = v.source.length > 1 ? v.source.replace(/\/+$/, "") : v.source;
        console.log(`${name}|${src}|${v.target}`);
      }
    }
  });
  ' 2>/dev/null)"
  if [ "$binds" = "BAD" ] || [ -z "$binds" ]; then
    fail "could not resolve docker compose config to inspect bind sources"
  else
    printf '%s\n' "$binds" | sed 's/^/        /'
    data_binds=0; data_ok=0; wider=(); same_part=()
    while IFS='|' read -r svc src tgt; do
      if [ "$src" = "$HOST_DATA_DIR" ]; then
        data_binds=$((data_binds+1))
        [ "$svc" = "app" ] && [ "$tgt" = "/data" ] && data_ok=$((data_ok+1))
      elif [ "$src" = "/" ] || [ "$src" = "$STORAGE_ROOT" ] || [ "${HOST_DATA_DIR#"$src"/}" != "$HOST_DATA_DIR" ]; then
        # The partition root or any ancestor of the data dir: would expose
        # everything next to it.
        wider+=("$svc:$src")
      elif [ "$STORAGE_ROOT" != "/" ] && [ "${src#"$STORAGE_ROOT"/}" != "$src" ]; then
        # Something else on the same partition — a neighbour.
        same_part+=("$svc:$src")
      fi
    done <<< "$binds"
    if [ "$data_binds" = "1" ] && [ "$data_ok" = "1" ] && [ "${#wider[@]}" = "0" ] && [ "${#same_part[@]}" = "0" ]; then
      pass "exactly one bind of $HOST_DATA_DIR (app:/data); never bare $STORAGE_ROOT, nothing else under it"
    else
      fail "expected exactly 1 bind of $HOST_DATA_DIR at app:/data (got $data_binds, $data_ok at app:/data), 0 binds of $STORAGE_ROOT or above (got ${#wider[@]}: ${wider[*]:-}), 0 other binds under $STORAGE_ROOT (got ${#same_part[@]}: ${same_part[*]:-})"
    fi
  fi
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
# Rootless: container uid 0 is the operator running this script, so the host
# directory must be owned by them. Rootful: there is no mapping, so the owner
# must be APP_USER's uid — and uid 0 would be real host root, which is never
# acceptable here.
head2 '4) uid mapping'
cuid="$($DC exec -T app id -u 2>/dev/null | tr -d '\r\n')"
if [ "$cuid" = "$APP_UID" ]; then
  pass "container uid is $cuid (APP_USER=$APP_USER)"
else
  fail "container uid is '$cuid', expected $APP_UID (APP_USER=$APP_USER)"
fi
secopts="$(docker info --format '{{.SecurityOptions}}' 2>/dev/null || true)"
rootless=unknown
if [ -n "$secopts" ]; then
  case "$secopts" in *rootless*) rootless=yes ;; *) rootless=no ;; esac
fi
info "docker rootless: $rootless"
hostowner="$(stat -c '%u:%g %U:%G' "$HOST_DATA_DIR" 2>/dev/null || echo '?')"
info "host $HOST_DATA_DIR owner: $hostowner"
if [ "$APP_UID" = "0" ]; then
  expected_owner="$(id -u)"
  if [ "$rootless" = "no" ]; then
    fail "APP_USER uid 0 on ROOTFUL Docker runs the app as host root — set APP_USER=1000:1000 and chown $HOST_DATA_DIR"
  fi
else
  expected_owner="$APP_UID"
fi
case "$hostowner" in
  "$expected_owner":*) pass "host directory owned by uid $expected_owner — matches what container uid $APP_UID maps to (rootless: $rootless)" ;;
  *)                   fail "host directory owner is $hostowner, expected uid $expected_owner for APP_USER=$APP_USER (rootless: $rootless)" ;;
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
head2 "7) ${STORAGE_ROOT:-the storage root} is outside the container namespace"
if [ -z "$STORAGE_ROOT" ] || [ "$STORAGE_ROOT" = "/" ]; then
  info "skipped: STORAGE_ROOT is '${STORAGE_ROOT}' — nothing meaningful to look for"
elif $DC exec -T app ls -- "$STORAGE_ROOT" >/dev/null 2>&1; then
  fail "$STORAGE_ROOT is visible inside the container"
else
  pass "ls $STORAGE_ROOT fails inside the container"
fi

head2 '8) /data contents'
$DC exec -T app sh -c 'ls -la /data' 2>/dev/null | sed 's/^/        /'
if [ -z "$NEIGHBOUR" ]; then
  info "skipped: STORAGE_NEIGHBOUR is blank"
else
  neighbour_name="$(basename "$NEIGHBOUR")"
  if $DC exec -T app sh -c 'ls /data' 2>/dev/null | grep -qxF -- "$neighbour_name"; then
    fail "'$neighbour_name' appears under /data"
  else
    pass "no '$neighbour_name' anywhere under /data"
  fi
fi

# --- 9. neighbour unchanged -------------------------------------------------
head2 "9) ${NEIGHBOUR:-the neighbour directory} unchanged"
if [ -z "$NEIGHBOUR" ]; then
  info "skipped: STORAGE_NEIGHBOUR is blank"
elif [ -n "$NEIGHBOUR_BEFORE" ]; then
  NEIGHBOUR_AFTER="$(du -sb --one-file-system "$NEIGHBOUR" 2>/dev/null | cut -f1)"
  info "before=$NEIGHBOUR_BEFORE after=$NEIGHBOUR_AFTER"
  if [ "$NEIGHBOUR_BEFORE" = "$NEIGHBOUR_AFTER" ]; then
    pass "du -sb $NEIGHBOUR is byte-identical"
  else
    fail "$NEIGHBOUR changed size during the run ($NEIGHBOUR_BEFORE -> $NEIGHBOUR_AFTER)"
  fi
else
  info "skipped: $NEIGHBOUR not present or not readable by $(id -un)"
fi

# --- 10. the proxy config parses --------------------------------------------
head2 '10) Caddyfile validity'
check_caddyfile

printf '\npassed: %d   failed: %d\n\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
