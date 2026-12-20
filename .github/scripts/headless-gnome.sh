#!/bin/bash
# Starts a headless GNOME Shell on a private virtual monitor, with the window extension of the driver, then runs the
# given command inside it. Run it under a private session bus:
#   dbus-run-session -- .github/scripts/headless-gnome.sh <command...>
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
bus_pid="" mock_pid="" shell_pid="" pw_pids=""
trap 'kill $shell_pid $pw_pids $mock_pid $bus_pid 2>/dev/null || true' EXIT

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
# The template's GetUser concatenates a string with the uint32 uid and fails, and GNOME Shell 51 asks for its own user
mock() { gdbus call --system --dest org.freedesktop.login1 --object-path /org/freedesktop/login1 --method "org.freedesktop.DBus.Mock.$1" "${@:2}" >/dev/null; }
mock AddMethod org.freedesktop.login1.Manager GetUser u o 'ret = "/org/freedesktop/login1/user/%d" % args[0]'
mock AddUser "$(id -u)" "$(id -un)" true

# GNOME Shell loads extensions when it starts, so the extension goes in first; nobody works at the session, so there
# are no hot corner and no animations either (see the script)
node "$root/scripts/configure-gnome-session.mjs" >/dev/null

# VIRTUAL_MONITOR lists the monitors, e.g. "1280x800 1600x900"
read -ra sizes <<<"${VIRTUAL_MONITOR:-}"
monitors=()
for size in ${sizes[@]+"${sizes[@]}"}; do
  monitors+=(--virtual-monitor "$size")
done
[ ${#monitors[@]} -gt 0 ] || monitors=(--virtual-monitor 1280x800)
# Streaming the screen needs PipeWire and the session manager that links its streams, which a desktop starts with systemd
if command -v pipewire >/dev/null && command -v wireplumber >/dev/null; then
  # An output whose sound the stream can record, as a container has no sound card
  pw_config="$(mktemp -d)"
  mkdir -p "$pw_config/pipewire/pipewire.conf.d"
  cat >"$pw_config/pipewire/pipewire.conf.d/null-sink.conf" <<'EOF_CONF'
context.objects = [
  { factory = adapter args = { factory.name = support.null-audio-sink node.name = null-sink media.class = Audio/Sink audio.position = [ FL FR ] } }
]
EOF_CONF
  XDG_CONFIG_HOME="$pw_config" pipewire >"${PIPEWIRE_LOG:-/tmp/pipewire.log}" 2>&1 &
  pw_pids="$!"
  wireplumber >"${WIREPLUMBER_LOG:-/tmp/wireplumber.log}" 2>&1 &
  pw_pids="$pw_pids $!"
fi
gnome-shell --headless --wayland --no-x11 "${monitors[@]}" --wayland-display "$WAYLAND_DISPLAY" >"$log" 2>&1 &
shell_pid=$!

# The extension owns its bus name once the shell is up
if ! gdbus wait --session --timeout 60 io.appium.LinuxDriver.Windows; then
  echo "GNOME Shell did not start:" >&2
  cat "$log" >&2
  exit 1
fi

"$@"
