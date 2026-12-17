#!/bin/bash
# Starts a headless Mutter on a private virtual monitor, then runs the given command inside it.
# Run it under a private session bus:   dbus-run-session -- scripts/ci/headless-gnome.sh <command...>
set -euo pipefail

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-$(mktemp -d)}"
chmod 700 "$XDG_RUNTIME_DIR"
export XDG_SESSION_TYPE=wayland WAYLAND_DISPLAY=wayland-0 GDK_BACKEND=wayland

mutter --headless --wayland --no-x11 --virtual-monitor "${VIRTUAL_MONITOR:-1280x800}" \
  --wayland-display "$WAYLAND_DISPLAY" >"${MUTTER_LOG:-/tmp/mutter.log}" 2>&1 &
mutter_pid=$!
trap 'kill "$mutter_pid" 2>/dev/null || true' EXIT

for _ in $(seq 1 50); do
  [ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] && break
  sleep 0.2
done
[ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] || { echo "Mutter did not start:" >&2; cat "${MUTTER_LOG:-/tmp/mutter.log}" >&2; exit 1; }

"$@"
