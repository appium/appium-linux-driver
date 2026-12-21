#!/bin/bash
# Installs the driver into a throwaway APPIUM_HOME, starts an Appium server and runs the functional tests.
# Needs a display session and the AT-SPI bus: run it through .github/scripts/headless-gnome.sh under dbus-run-session.
set -euo pipefail

cd "$(dirname "$0")/../.."
export APPIUM_HOME="$(mktemp -d)"
export APPIUM_TEST_SERVER_HOST=127.0.0.1 APPIUM_TEST_SERVER_PORT="${APPIUM_TEST_SERVER_PORT:-4723}"

cargo build --locked --workspace --manifest-path native/Cargo.toml
# The driver looks for the helper in the release build, not in this debug build
export APPIUM_LINUX_HELPER="${CARGO_TARGET_DIR:-$PWD/native/target}/debug/appium-linux-helper"
export APPIUM_LINUX_STREAMER="${CARGO_TARGET_DIR:-$PWD/native/target}/debug/appium-linux-streamer"
npx appium driver install --source=local "$PWD"
# Not through npx, whose PID is not the server's: killing it would leave the server running
node_modules/.bin/appium --address "$APPIUM_TEST_SERVER_HOST" --port "$APPIUM_TEST_SERVER_PORT" >/tmp/appium.log 2>&1 &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true' EXIT

for _ in $(seq 1 60); do
  curl -sf "http://$APPIUM_TEST_SERVER_HOST:$APPIUM_TEST_SERVER_PORT/status" >/dev/null && break
  sleep 1
done
curl -sf "http://$APPIUM_TEST_SERVER_HOST:$APPIUM_TEST_SERVER_PORT/status" >/dev/null || { cat /tmp/appium.log >&2; exit 1; }

status=0
if [ -n "${E2E_TEST_FILES:-}" ]; then
  # A subset of build/test/functional, e.g. E2E_TEST_FILES=build/test/functional/helper-input.test.js
  npm run build && node --enable-source-maps --test --test-concurrency=1 --test-timeout=600000 $E2E_TEST_FILES || status=$?
else
  npm run e2e-test || status=$?
fi
[ "$status" -eq 0 ] || { echo "--- Appium log" >&2; tail -n 80 /tmp/appium.log >&2; }
exit "$status"
