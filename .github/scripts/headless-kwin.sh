#!/bin/bash
# Starts a headless KWin on a private virtual monitor, then runs the given command inside it.
# Run it under a private session bus:   dbus-run-session -- .github/scripts/headless-kwin.sh <command...>
# In a container KWin needs the SYS_NICE capability.
set -euo pipefail

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-$(mktemp -d)}"
chmod 700 "$XDG_RUNTIME_DIR"
export XDG_SESSION_TYPE=wayland WAYLAND_DISPLAY=wayland-0 QT_QPA_PLATFORM=wayland
# KWin 6.0 to 6.7 offers the fake input interface only to a trusted client; this session is private to the tests
# KWin 6.0 to 6.7 lets a client take screenshots only through a desktop file, unless this is set
export KWIN_SCREENSHOT_NO_PERMISSION_CHECKS=1
export KWIN_WAYLAND_NO_PERMISSION_CHECKS=1

# A socket that exists before KWin starts belongs to another compositor, and the wait below would accept it
[ ! -e "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] || { echo "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY exists already; use another XDG_RUNTIME_DIR" >&2; exit 1; }

KWIN_LOG="${KWIN_LOG:-/tmp/kwin.log}"
kwin_wayland --virtual --no-lockscreen --width "${VIRTUAL_WIDTH:-1280}" --height "${VIRTUAL_HEIGHT:-800}" \
  --socket "$WAYLAND_DISPLAY" >"$KWIN_LOG" 2>&1 &
kwin_pid=$!
trap 'kill "$kwin_pid" 2>/dev/null || true' EXIT

for _ in $(seq 1 50); do
  [ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] && break
  sleep 0.2
done
[ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] || { echo "KWin did not start:" >&2; cat "$KWIN_LOG" >&2; exit 1; }

"$@"
