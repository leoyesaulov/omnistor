#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# init-storage.sh — create Omnistor's data directory on the storage partition.
#
# Configured from the rendered .env.compose through deploy/env.sh (`make
# init-storage` renders it first, from .env and then the environment):
#   HOST_DATA_DIR          the directory to create, e.g. /storage/omnistor
#   STORAGE_ROOT           the partition it must live on; default: its parent
#   EXPECTED_STORAGE_UUID  the filesystem UUID that partition must have;
#                          blank skips the check
#
# Idempotent. Touches nothing under $STORAGE_ROOT except $HOST_DATA_DIR
# itself. Needs no sudo and does no chown: the directory stays owned by the
# invoking user, which is exactly what container uid 0 maps to under rootless
# Docker (on rootful Docker, chown it to APP_USER yourself afterwards; the
# script says so when APP_USER is not 0:0).
#
# The paranoia below exists because a data partition is typically mounted
# with `nofail` (on the reference host, /storage is). If the partition ever
# fails to mount, $STORAGE_ROOT is a plain empty directory on the root
# filesystem, and blindly mkdir-ing into it would silently split the data set
# and fill `/`. So: every check runs BEFORE anything is created.
# ---------------------------------------------------------------------------
set -euo pipefail

die() { printf '\n  ABORT: %s\n\n' "$*" >&2; exit 1; }
ok()  { printf '  ok    %s\n' "$*"; }
note(){ printf '  ..    %s\n' "$*"; }

# shellcheck source=deploy/env.sh
. "$(dirname "$0")/env.sh"

problem="$(data_dir_problem)"
[ -z "$problem" ] || die "$problem"

DATA_DIR="$HOST_DATA_DIR"
SENTINEL_NAME=".omnistor-volume"
EXPECTED_UUID="$EXPECTED_STORAGE_UUID"

printf '\n== omnistor init-storage ==\n\n'
note "HOST_DATA_DIR=$DATA_DIR  STORAGE_ROOT=$STORAGE_ROOT"

# --- 1. the storage root must exist ----------------------------------------
[ -d "$STORAGE_ROOT" ] || die "$STORAGE_ROOT does not exist."

# --- 2. it must be a real mount point, not a directory on / ----------------
root_dev="$(stat -c '%d' /)"
storage_dev="$(stat -c '%d' "$STORAGE_ROOT")"
if [ "$storage_dev" = "$root_dev" ]; then
  die "$STORAGE_ROOT is on the SAME filesystem as / (device id $root_dev).
         The storage partition is not mounted. If /etc/fstab uses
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
  if [ -z "$EXPECTED_UUID" ]; then
    note "EXPECTED_STORAGE_UUID is blank — not checking which partition this is."
    [ -z "$uuid" ] || note "to pin it, set EXPECTED_STORAGE_UUID=$uuid (.env or the deploy variables)"
  elif [ -z "$uuid" ]; then
    note "findmnt reports no UUID for $STORAGE_ROOT — cannot compare with $EXPECTED_UUID"
  elif [ "$uuid" != "$EXPECTED_UUID" ]; then
    die "$STORAGE_ROOT is backed by UUID $uuid, expected $EXPECTED_UUID.
         Some other filesystem is mounted there. If you repartitioned on
         purpose, set EXPECTED_STORAGE_UUID=$uuid (.env or the deploy
         variables) and re-run."
  else
    ok "backing device matches the expected UUID"
  fi
elif [ -n "$EXPECTED_UUID" ]; then
  note "findmnt not available — cannot check EXPECTED_STORAGE_UUID"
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
if [ "$APP_UID" != "0" ]; then
  note "APP_USER=$APP_USER (rootful Docker): the container writes as that uid, so once:"
  note "  sudo chown -R $APP_USER $DATA_DIR"
fi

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
# A `device=<n>` line holding the decimal st_dev of the directory — the
# format the app parses (src/config.ts ensureDataDirs, /^device=(\d+)$/m).
# With REQUIRE_VOLUME_SENTINEL=1 the app compares it with
# fs.statSync(DATA_DIR).dev at startup and exits loudly on a mismatch, a
# missing file, or a file without that line, so a wrong or unmounted
# filesystem cannot be written to. Other lines (the app adds `created=` when
# it writes the file itself) are ignored.
#
# Older versions of this script wrote the bare number, which the app refuses;
# such a file is rewritten in the new format.
sentinel="$DATA_DIR/$SENTINEL_NAME"
write_sentinel() { printf 'device=%s\n' "$data_dev" > "$sentinel"; }
if [ -f "$sentinel" ]; then
  recorded="$(sed -n 's/^device=\([0-9][0-9]*\)[[:space:]]*$/\1/p' "$sentinel" | head -n 1 || true)"
  if [ -n "$recorded" ] && [ "$recorded" = "$data_dev" ]; then
    ok "sentinel $SENTINEL_NAME already correct (device=$data_dev)"
  elif [ -z "$recorded" ] && [ "$(tr -d '[:space:]' < "$sentinel" || true)" = "$data_dev" ]; then
    write_sentinel
    ok "sentinel was in the old bare-number format — rewritten as device=$data_dev"
  else
    note "sentinel says '$(tr '\n' ' ' < "$sentinel" || true)', filesystem says device=$data_dev — rewriting"
    write_sentinel
    ok "sentinel updated to device=$data_dev"
  fi
else
  write_sentinel
  ok "wrote sentinel $sentinel (device=$data_dev)"
fi
chmod 0640 "$sentinel"

# --- 7. prove we did not disturb the neighbours ----------------------------
printf '\n  %s now contains:\n' "$STORAGE_ROOT"
ls -1A "$STORAGE_ROOT" | sed 's/^/    /'
printf '\n  (everything else there is untouched and is NOT mounted into any\n'
printf '   container — only %s is.)\n\n' "$DATA_DIR"

printf 'done. next: make up\n\n'
