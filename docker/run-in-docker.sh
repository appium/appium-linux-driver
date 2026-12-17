#!/bin/bash
# Runs a command from the repository root inside the test image, on a clean copy of the sources.
#   docker/run-in-docker.sh 'npm install && npm test'
#   docker/run-in-docker.sh 'npm install && dbus-run-session -- scripts/ci/headless-gnome.sh scripts/ci/run-e2e.sh'
# Works with Colima: export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock
# SKIP_IMAGE_BUILD=1 uses the image that is already loaded (CI builds it with a layer cache);
# NPM_CACHE_DIR=<directory> keeps the npm cache there instead of in a named volume (CI restores it between runs).
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
[ -n "${SKIP_IMAGE_BUILD:-}" ] || docker build -t appium-linux-driver-test "$root/docker"
docker run --rm -v "$root":/src:ro -v "${NPM_CACHE_DIR:-appium-linux-driver-npm-cache}":/home/tester/.npm appium-linux-driver-test bash -c '
  set -euo pipefail
  mkdir -p /home/tester/work && cd /home/tester/work
  # tar exits with 1 for files that changed while reading, which is harmless here
  tar -C /src --exclude=node_modules --exclude=build --exclude=native/target --exclude=.git -cf /tmp/src.tar . || [ $? -eq 1 ]
  tar -xf /tmp/src.tar
  '"$1"
