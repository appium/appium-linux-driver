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

Input goes through KWin's `org_kde_kwin_fake_input` protocol. KWin ignores that protocol for a client that it does
not trust, without an error, so a session that is started for tests sets `KWIN_WAYLAND_NO_PERMISSION_CHECKS=1`, as
the script does. A desktop session of a user is not set up that way, and the helper cannot tell that its input is
being dropped there. Attaching to such a session needs the RemoteDesktop portal, which is not implemented yet.

The first window of a headless KWin session is centered on the screen, as in Mutter. A pointer click needs the
pointer to rest on the window for about 100 ms before the press, which the helper takes care of.

## Newly launched apps

A starting app publishes its tree in stages. The driver waits until the node count stops changing (up to
`appium:launchTimeout`) before the session starts.
