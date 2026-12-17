#!/bin/bash
# Runs a command from the repository root inside the test image, on a clean copy of the sources.
#   docker/run-in-docker.sh 'npm install && npm test'
#   docker/run-in-docker.sh 'npm install && dbus-run-session -- scripts/ci/headless-gnome.sh scripts/ci/run-e2e.sh'
# Works with Colima: export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock
# SKIP_IMAGE_BUILD=1 uses the image that is already loaded (CI builds it with a layer cache);
# NPM_CACHE_DIR and CARGO_CACHE_DIR=<directory> keep the npm cache and the cargo registry and build output there
# instead of in named volumes (CI restores them between runs).
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
[ -n "${SKIP_IMAGE_BUILD:-}" ] || docker build -t appium-linux-driver-test "$root/docker"
docker run --rm -v "$root":/src:ro -v "${NPM_CACHE_DIR:-appium-linux-driver-npm-cache}":/home/tester/.npm \
  -v "${CARGO_CACHE_DIR:-appium-linux-driver-cargo-cache}":/home/tester/.cargo-cache \
  -e CARGO_HOME=/home/tester/.cargo-cache -e CARGO_TARGET_DIR=/home/tester/.cargo-cache/target \
  appium-linux-driver-test bash -c '
  set -euo pipefail
  mkdir -p /home/tester/work && cd /home/tester/work
  # tar exits with 1 for files that changed while reading, which is harmless here
  tar -C /src --exclude=node_modules --exclude=build --exclude=native/target --exclude=.git -cf /tmp/src.tar . || [ $? -eq 1 ]
  tar -xf /tmp/src.tar
  '"$1"
