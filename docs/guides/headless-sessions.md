---
title: Headless Sessions
---

CI machines have no desktop. The driver needs two things from the session: the **AT-SPI bus**, and, for
Wayland apps, a **compositor**. Both can run without a display or GPU.

## GNOME (Mutter)

```bash
dbus-run-session -- bash -c '
  mutter --headless --wayland --no-x11 --virtual-monitor 1280x800 --wayland-display wayland-0 &
  export WAYLAND_DISPLAY=wayland-0 GDK_BACKEND=wayland
  appium
'
```

`scripts/ci/headless-gnome.sh` in the repository does this and waits for the compositor socket.

## Containers

`docker/Dockerfile` builds a test image with Mutter, GNOME Calculator, Node.js and Rust (Ubuntu 26.04).

```bash
export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock   # when using Colima on macOS
docker/run-in-docker.sh 'npm install && npm test'
docker/run-in-docker.sh 'npm install && dbus-run-session -- scripts/ci/headless-gnome.sh scripts/ci/run-e2e.sh'
```

The image runs natively on Apple Silicon.

## KDE (KWin)

`kwin_wayland --virtual` works for the accessibility tree and for input. `scripts/ci/headless-kwin.sh` starts it on a
private virtual monitor, like `headless-gnome.sh` does for Mutter:

```bash
dbus-run-session -- scripts/ci/headless-kwin.sh <command...>
```

Install `kwin-common` as well, which holds KWin's plugins. KWin needs the `SYS_NICE` capability in a container
(`--cap-add=SYS_NICE`). Screenshots on KDE need OpenGL compositing and are not available in GPU-less containers.

Input goes through KWin's `org_kde_kwin_fake_input` protocol. KWin 6.0 to 6.7 offers that protocol only to a
trusted client, so the helper reports that the interface is not offered otherwise. A session that is started for tests
sets `KWIN_WAYLAND_NO_PERMISSION_CHECKS=1`, as the script does. A desktop session of a user is not set up that way, and
a client is trusted there only through a desktop file that lists `org_kde_kwin_fake_input` in
`X-KDE-Wayland-Interfaces`. Later KWin versions drop the variable and restrict only sandboxed clients. Attaching to a
session of a user without that desktop file needs the RemoteDesktop portal, which is not implemented yet.

The first window of a headless KWin session is centered on the screen, as in Mutter. Qt clients miss a click
that follows a pointer move within about 100 ms, so the helper waits before a press.

## Newly launched apps

A starting app publishes its tree in stages. The driver waits until the node count stops changing (up to
`appium:launchTimeout`) before the session starts.
