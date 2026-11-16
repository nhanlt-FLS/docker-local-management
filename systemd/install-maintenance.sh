#!/usr/bin/env bash
# Installs the dlm-maintenance systemd user timer: a daily sweep that raises the
# Apache request limits in every local WordPress container (and prunes localhost
# cookies when Firefox is closed), so /wp-admin/ never dies with
# "400 Bad Request - Size of a request header field exceeds server limit".
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="$HOME/.config/systemd/user"

mkdir -p "$UNIT_DIR"
cp "$REPO_DIR/systemd/dlm-maintenance.service" "$UNIT_DIR/dlm-maintenance.service"
cp "$REPO_DIR/systemd/dlm-maintenance.timer" "$UNIT_DIR/dlm-maintenance.timer"
chmod +x "$REPO_DIR/systemd/dlm-sweep.py"

systemctl --user daemon-reload
systemctl --user enable --now dlm-maintenance.timer

# Heal what is broken right now instead of waiting for 04:00.
systemctl --user start dlm-maintenance.service || true

systemctl --user --no-pager list-timers dlm-maintenance.timer || true
echo
echo "Installed. Useful commands:"
echo "  systemctl --user status dlm-maintenance.timer"
echo "  systemctl --user start dlm-maintenance.service     # run the sweep now"
echo "  journalctl --user -u dlm-maintenance.service -n 50 # last run log"
echo "  $REPO_DIR/systemd/dlm-sweep.py all --dry-run       # preview changes"