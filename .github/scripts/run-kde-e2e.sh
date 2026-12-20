#!/bin/bash
# Builds the native helper and runs the tests that need KWin (test/kde). They talk to the helper and to the AT-SPI bus
# directly, so no Appium server is started. Needs a KWin session: run it through .github/scripts/headless-kwin.sh under dbus-run-session.
set -euo pipefail

cd "$(dirname "$0")/../.."

cargo build --locked --workspace --manifest-path native/Cargo.toml
# The driver looks for the helper in the release build, not in this debug build
export APPIUM_LINUX_HELPER="${CARGO_TARGET_DIR:-$PWD/native/target}/debug/appium-linux-helper"
export APPIUM_LINUX_STREAMER="${CARGO_TARGET_DIR:-$PWD/native/target}/debug/appium-linux-streamer"
npm run kde-test
