#!/usr/bin/env bash
# Install or refresh the daily data backup timer on the production host.
# Without APPLY=1 this only reports what would change and needs no privileges.
set -euo pipefail

APPLY="${APPLY:-0}"
SOURCE_DIR="${SOURCE_DIR:-deploy/systemd}"
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
UNITS=(rollthedice-backup.service rollthedice-backup.timer)

if [[ "$APPLY" != "0" && "$APPLY" != "1" ]]; then
  echo "APPLY must be 0 or 1" >&2
  exit 2
fi

sources=()
for unit in "${UNITS[@]}"; do
  if [[ ! -f "$SOURCE_DIR/$unit" ]]; then
    echo "Missing unit source: $SOURCE_DIR/$unit" >&2
    exit 1
  fi
  sources+=("$SOURCE_DIR/$unit")
done

# The service starts the script by its absolute path. Installed from any other
# checkout, the timer would run a different or missing file every night.
script="$(sed -n 's|^ExecStart=/usr/bin/python3 -I \([^ ]*\) .*|\1|p' "$SOURCE_DIR/rollthedice-backup.service")"
if [[ -z "$script" || "$script" != "$(pwd -P)/scripts/backup_data.py" || ! -f "$script" ]]; then
  echo "Run this from the checkout that the service starts: ${script:-unknown}" >&2
  exit 1
fi

# The sandbox of the service only starts when exactly its own archive directory
# exists, so that directory is read from the unit and cannot be set here.
backup_dir="$(sed -n 's|^ExecStart=.*[[:space:]]--target[[:space:]]\{1,\}\([^[:space:]]*\).*|\1|p' \
  "$SOURCE_DIR/rollthedice-backup.service")"
writable=" $(sed -n 's|^ReadWritePaths=||p' "$SOURCE_DIR/rollthedice-backup.service" | tr -s '[:space:]' ' ') "
if [[ "$backup_dir" != /?* || "$writable" != *" $backup_dir "* ]]; then
  echo "The service names no writable absolute --target directory: ${backup_dir:-none}" >&2
  exit 1
fi

if command -v systemd-analyze >/dev/null 2>&1; then
  # Without this switch systemd-analyze reports warnings but still returns 0.
  systemd-analyze verify --recursive-errors=no "${sources[@]}"
elif [[ "$APPLY" == "1" ]]; then
  echo "systemd-analyze is required to check the units before installing them." >&2
  exit 1
fi

echo "Archive directory: $backup_dir (root only)"
for unit in "${UNITS[@]}"; do
  if cmp -s "$SOURCE_DIR/$unit" "$UNIT_DIR/$unit"; then
    echo "Unchanged: $UNIT_DIR/$unit"
  else
    echo "Install:   $UNIT_DIR/$unit"
  fi
done

if [[ "$APPLY" != "1" ]]; then
  echo "Dry run only. Re-run with APPLY=1 to install the units and enable the timer."
  exit 0
fi

sudo -n install -d -m 0700 -o root -g root "$backup_dir"
for unit in "${UNITS[@]}"; do
  sudo -n install -m 0644 -o root -g root "$SOURCE_DIR/$unit" "$UNIT_DIR/$unit"
done
sudo -n systemctl daemon-reload
sudo -n systemctl enable --now rollthedice-backup.timer
systemctl list-timers rollthedice-backup.timer --no-pager
echo "Timer enabled. Take the first backup now with: sudo systemctl start rollthedice-backup.service"
