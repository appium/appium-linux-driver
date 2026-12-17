#!/bin/bash
# Starts a headless GNOME Shell on a private virtual monitor, with the window extension of the driver, then runs the
# given command inside it. Run it under a private session bus:
#   dbus-run-session -- scripts/ci/headless-gnome.sh <command...>
# GNOME Shell asks logind on the system bus, which a container lacks: a private bus with a mocked logind stands in.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-$(mktemp -d)}"
chmod 700 "$XDG_RUNTIME_DIR"
export XDG_DATA_HOME="${XDG_DATA_HOME:-$(mktemp -d)}"
export APPIUM_LINUX_FOCUS_NEW_WINDOWS=1
export XDG_SESSION_TYPE=wayland WAYLAND_DISPLAY=wayland-0 GDK_BACKEND=wayland
log="${SHELL_LOG:-/tmp/gnome-shell.log}"

# Whatever started is stopped when the script ends, also when a step in between fails
bus_pid="" mock_pid="" shell_pid=""
trap 'kill $shell_pid $mock_pid $bus_pid 2>/dev/null || true' EXIT

export DBUS_SYSTEM_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/system-bus"
dbus-daemon --session --address="$DBUS_SYSTEM_BUS_ADDRESS" --nofork >/dev/null 2>&1 &
bus_pid=$!
for _ in $(seq 1 50); do
  [ -S "$XDG_RUNTIME_DIR/system-bus" ] && break
  sleep 0.1
done
python3 -m dbusmock --system -t logind >/dev/null 2>&1 &
mock_pid=$!
# The shell asks logind when it starts, so the mock has to be there by then
gdbus wait --system --timeout 10 org.freedesktop.login1

# GNOME Shell loads extensions when it starts, so the extension goes in first
node "$root/scripts/install-gnome-extension.mjs" >/dev/null

# Nobody works at the session: no hot corner, no animations (see the script)
node "$root/scripts/configure-gnome-session.mjs" >/dev/null

gnome-shell --headless --wayland --no-x11 --virtual-monitor "${VIRTUAL_MONITOR:-1280x800}" \
  --wayland-display "$WAYLAND_DISPLAY" >"$log" 2>&1 &
shell_pid=$!

# The extension owns its bus name once the shell is up
if ! gdbus wait --session --timeout 60 io.appium.LinuxDriver.Windows; then
  echo "GNOME Shell did not start:" >&2
  cat "$log" >&2
  exit 1
fi

"$@"
