#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# init-storage.sh — create Omnistor's data directory on the storage partition.
#
# Idempotent. Touches nothing under /storage except /storage/omnistor itself.
# Needs no sudo and does no chown: the directory stays owned by the invoking
# user (omni, uid 1000), which is exactly what container uid 0 maps to under
# rootless Docker.
#
# The paranoia below exists because /storage is mounted with `nofail`. If the
# partition ever fails to mount, /storage is a plain empty directory on the
# 52 GB root filesystem, and blindly mkdir-ing into it would silently split
# the data set and fill `/`. So: every check runs BEFORE anything is created.
# ---------------------------------------------------------------------------
set -euo pipefail

STORAGE_ROOT="${STORAGE_ROOT:-/storage}"
DATA_DIR="${DATA_DIR_HOST:-${STORAGE_ROOT}/omnistor}"
SENTINEL_NAME=".omnistor-volume"
# Expected backing device for /storage. Override only if you repartition.
EXPECTED_UUID="${EXPECTED_STORAGE_UUID:-26a1a152-3520-4569-bb9f-42375385672e}"

die() { printf '\n  ABORT: %s\n\n' "$*" >&2; exit 1; }
ok()  { printf '  ok    %s\n' "$*"; }
note(){ printf '  ..    %s\n' "$*"; }

printf '\n== omnistor init-storage ==\n\n'

# --- 1. /storage must exist ------------------------------------------------
[ -d "$STORAGE_ROOT" ] || die "$STORAGE_ROOT does not exist."

# --- 2. /storage must be a real mount point, not a directory on / ----------
root_dev="$(stat -c '%d' /)"
storage_dev="$(stat -c '%d' "$STORAGE_ROOT")"
if [ "$storage_dev" = "$root_dev" ]; then
  die "$STORAGE_ROOT is on the SAME filesystem as / (device id $root_dev).
         The storage partition is not mounted. Because /etc/fstab uses
         'nofail', this fails silently at boot. Fix the mount first:
           sudo mount $STORAGE_ROOT   # or: sudo systemctl daemon-reload && sudo mount -a
         Refusing to create $DATA_DIR on the root partition."
fi
ok "$STORAGE_ROOT is a separate filesystem (device id $storage_dev)"

# --- 3. and it should be the partition we expect ---------------------------
if command -v findmnt >/dev/null 2>&1; then
  src="$(findmnt -no SOURCE  --target "$STORAGE_ROOT" || true)"
  uuid="$(findmnt -no UUID   --target "$STORAGE_ROOT" || true)"
  fstype="$(findmnt -no FSTYPE --target "$STORAGE_ROOT" || true)"
  note "mounted from ${src:-?} (${fstype:-?}) uuid=${uuid:-?}"
  if [ -n "$EXPECTED_UUID" ] && [ -n "$uuid" ] && [ "$uuid" != "$EXPECTED_UUID" ]; then
    die "$STORAGE_ROOT is backed by UUID $uuid, expected $EXPECTED_UUID.
         Some other filesystem is mounted there. If you repartitioned on
         purpose, re-run with EXPECTED_STORAGE_UUID=$uuid."
  fi
  [ -n "$uuid" ] && ok "backing device matches the expected UUID"
fi

# --- 4. create / normalise the directory (idempotent) ----------------------
if [ -d "$DATA_DIR" ]; then
  ok "$DATA_DIR already exists"
else
  mkdir -m 0750 "$DATA_DIR"
  ok "created $DATA_DIR"
fi
chmod 0750 "$DATA_DIR"
ok "mode 0750, owner $(stat -c '%U:%G (%u:%g)' "$DATA_DIR")"

# --- 5. post-create verification: did it land on the right filesystem? -----
data_dev="$(stat -c '%d' "$DATA_DIR")"
if [ "$data_dev" = "$root_dev" ]; then
  die "$DATA_DIR ended up on the ROOT filesystem (device id $root_dev).
         This should be impossible after the checks above. Investigate before
         starting the stack; do not let it write there."
fi
if [ "$data_dev" != "$storage_dev" ]; then
  die "$DATA_DIR is on device $data_dev but $STORAGE_ROOT is on $storage_dev.
         Something is mounted over or under it. Investigate."
fi
ok "$DATA_DIR is on the storage partition (device id $data_dev)"

# --- 6. mount sentinel -----------------------------------------------------
# Exactly one line: the decimal st_dev of the directory. The app compares it
# with fs.statSync(DATA_DIR).dev at startup and exits loudly on a mismatch or
# if the file is missing, so a wrong or unmounted filesystem cannot be
# written to. Keep the file single-line — the parser trims and compares.
sentinel="$DATA_DIR/$SENTINEL_NAME"
if [ -f "$sentinel" ]; then
  existing="$(tr -d '[:space:]' < "$sentinel" || true)"
  if [ "$existing" = "$data_dev" ]; then
    ok "sentinel $SENTINEL_NAME already correct ($data_dev)"
  else
    note "sentinel says '$existing', filesystem says '$data_dev' — rewriting"
    printf '%s\n' "$data_dev" > "$sentinel"
    ok "sentinel updated to $data_dev"
  fi
else
  printf '%s\n' "$data_dev" > "$sentinel"
  ok "wrote sentinel $sentinel ($data_dev)"
fi
chmod 0640 "$sentinel"

# --- 7. prove we did not disturb the neighbours ----------------------------
printf '\n  %s now contains:\n' "$STORAGE_ROOT"
ls -1A "$STORAGE_ROOT" | sed 's/^/    /'
printf '\n  (lost+found and sanos are untouched and are NOT mounted into any\n'
printf '   container — only %s is.)\n\n' "$DATA_DIR"

printf 'done. next: docker compose up -d --build\n\n'
