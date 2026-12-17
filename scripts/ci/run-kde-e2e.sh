#!/bin/bash
# Builds the native helper and runs the tests that need KWin (test/kde). They talk to the helper and to the AT-SPI bus
# directly, so no Appium server is started. Needs a KWin session: run it through scripts/ci/headless-kwin.sh under dbus-run-session.
set -euo pipefail

cd "$(dirname "$0")/../.."

cargo build --locked --manifest-path native/Cargo.toml
# A cached build directory is outside the checkout, where the helper is looked for
[ -z "${CARGO_TARGET_DIR:-}" ] || export APPIUM_LINUX_HELPER="$CARGO_TARGET_DIR/debug/appium-linux-helper"
npm run kde-test
