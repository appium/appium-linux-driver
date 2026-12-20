# Test environment: headless GNOME Shell (Mutter) + AT-SPI + GTK4/Qt demo apps + Node.js + Rust.
# Runs the same on Apple Silicon (arm64) and CI (amd64).  See docs/guides/headless-sessions.md and docs/guides/compositor-setup.md
# Stages: `gnome` is the test image; `kde` adds KWin (Plasma's compositor) and KCalc, a Qt application.
# Build one with `docker build --target gnome|kde`; without a target the last stage, `kde`, is built.
# ubuntu:latest is the newest LTS. BASE_IMAGE is another Ubuntu, e.g. ubuntu:devel for the newest desktops; the matrix of .github/workflows/functional-test.yml picks them
ARG BASE_IMAGE=ubuntu:latest
FROM ${BASE_IMAGE} AS gnome
ENV DEBIAN_FRONTEND=noninteractive
# The e2e image runs against the sources; the install hook would only add a needless cargo build
ENV APPIUM_LINUX_SKIP_HELPER_BUILD=1
ARG NODE_VERSION=24.15.0

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl xz-utils git build-essential pkg-config rustc cargo \
      gnome-shell gnome-calculator python3-gi gir1.2-gtk-4.0 at-spi2-core dbus dbus-user-session python3-dbusmock \
      libgl1-mesa-dri libglx-mesa0 libegl-mesa0 fonts-dejavu-core adwaita-icon-theme gsettings-desktop-schemas \
      procps psmisc pipewire wireplumber libpipewire-0.3-dev libclang-dev libopenh264-dev libfdk-aac2 \
    && rm -rf /var/lib/apt/lists/*

# Node.js from nodejs.org: the distro package lags behind the versions that Appium requires
RUN arch="$(dpkg --print-architecture | sed 's/amd64/x64/')" \
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.xz" \
       | tar -xJ -C /usr/local --strip-components=1

# The npm and cargo caches are named volumes in docker/run-in-docker.sh; creating the directories here makes them writable
RUN useradd -m -s /bin/bash tester && mkdir -p /home/tester/.npm /home/tester/.cargo-cache \
    && chown tester:tester /home/tester/.npm /home/tester/.cargo-cache
USER tester
WORKDIR /home/tester

# KWin needs the SYS_NICE capability in a container (docker run --cap-add=SYS_NICE); its plugins are in kwin-common.
# breeze is the window decoration: without one a Qt application draws its own title bar, which KWin cannot tell apart
# from the content
FROM gnome AS kde
USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
      kwin-wayland kwin-common kwin-data kcalc qt6-wayland breeze \
    && rm -rf /var/lib/apt/lists/*
USER tester
