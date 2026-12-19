#!/bin/bash
# Runs a command, or a shell, in a headless GNOME session in the development container.
# KWin is installed too: DEV_SESSION=kwin docker/dev.sh starts a KDE session instead (.github/scripts/headless-kwin.sh).
# The repository is mounted, so edits on the host are seen at once. The build output of Linux
# (node_modules, native/target, the cargo cache) lives in Docker volumes and does not mix with macOS.
#   docker/dev.sh                                          # a shell in the session
#   docker/dev.sh cargo test --manifest-path native/Cargo.toml
#   docker/dev.sh .github/scripts/run-e2e.sh                    # after `npm install` in the container
#   docker/dev.sh --build ...                              # builds the images again, e.g. after a change of a Dockerfile
# Works with Colima: export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
build=
if [ "${1:-}" = "--build" ]; then build=1; shift; fi
if [ -n "$build" ] || ! docker image inspect appium-linux-driver-dev >/dev/null 2>&1; then
  docker build -q --target kde -t appium-linux-driver-kde "$root/docker" >/dev/null
  docker build -q -t appium-linux-driver-dev -f "$root/docker/Dockerfile.dev" "$root/docker" >/dev/null
fi

tty=(-i)
[ -t 0 ] && [ -t 1 ] && tty=(-it)
[ "$#" -gt 0 ] || set -- bash

exec docker run --rm --cap-add=SYS_NICE "${tty[@]}" \
  -v "$root":/workspace \
  -v appium-linux-driver-dev-node-modules:/workspace/node_modules \
  -v appium-linux-driver-dev-target:/workspace/native/target \
  -v appium-linux-driver-dev-cargo:/cargo \
  -v appium-linux-driver-npm-cache:/home/tester/.npm \
  appium-linux-driver-dev \
  dbus-run-session -- ".github/scripts/headless-${DEV_SESSION:-gnome}.sh" "$@"
