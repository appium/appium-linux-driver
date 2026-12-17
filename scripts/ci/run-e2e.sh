#!/bin/bash
# Installs the driver into a throwaway APPIUM_HOME, starts an Appium server and runs the functional tests.
# Needs a display session and the AT-SPI bus: run it through scripts/ci/headless-gnome.sh under dbus-run-session.
set -euo pipefail

cd "$(dirname "$0")/../.."
export APPIUM_HOME="$(mktemp -d)"
export APPIUM_TEST_SERVER_HOST=127.0.0.1 APPIUM_TEST_SERVER_PORT="${APPIUM_TEST_SERVER_PORT:-4723}"

cargo build --locked --manifest-path native/Cargo.toml
# A cached build directory is outside the checkout, where the driver does not look for the helper
[ -z "${CARGO_TARGET_DIR:-}" ] || export APPIUM_LINUX_HELPER="$CARGO_TARGET_DIR/debug/appium-linux-helper"
npx appium driver install --source=local "$PWD"
npx appium --address "$APPIUM_TEST_SERVER_HOST" --port "$APPIUM_TEST_SERVER_PORT" >/tmp/appium.log 2>&1 &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true' EXIT

for _ in $(seq 1 60); do
  curl -sf "http://$APPIUM_TEST_SERVER_HOST:$APPIUM_TEST_SERVER_PORT/status" >/dev/null && break
  sleep 1
done
curl -sf "http://$APPIUM_TEST_SERVER_HOST:$APPIUM_TEST_SERVER_PORT/status" >/dev/null || { cat /tmp/appium.log >&2; exit 1; }

status=0
npm run e2e-test || status=$?
[ "$status" -eq 0 ] || { echo "--- Appium log" >&2; tail -n 80 /tmp/appium.log >&2; }
exit "$status"
