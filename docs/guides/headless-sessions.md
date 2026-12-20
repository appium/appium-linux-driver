---
title: Headless Sessions
---

CI machines have no desktop. The driver needs two things from the session: the **AT-SPI bus**, and, for
Wayland apps, a **compositor**. Both can run without a display or GPU. Start Appium inside the session, so that it
sees `DBUS_SESSION_BUS_ADDRESS` and `WAYLAND_DISPLAY`.

## GNOME (Mutter)

```bash
dbus-run-session -- bash -c '
  mutter --headless --wayland --no-x11 --virtual-monitor 1280x800 --wayland-display wayland-0 &
  export WAYLAND_DISPLAY=wayland-0 GDK_BACKEND=wayland
  appium
'
```

A bare Mutter is enough for the AT-SPI commands and for keyboard input. Window position, pointer moves, screenshots
and the clipboard need GNOME Shell with the driver's [extension](compositor-setup.md#gnome-shell-extension):

```bash
appium driver run linux configure-gnome-session          # once, before the shell starts
APPIUM_LINUX_FOCUS_NEW_WINDOWS=1 gnome-shell --headless --wayland --no-x11 \
  --virtual-monitor 1280x800 --wayland-display wayland-0 &
```

`.github/scripts/headless-gnome.sh` in the repository does this (with a temporary `XDG_DATA_HOME`), starts PipeWire and
WirePlumber if they are installed, and waits for the extension. In a container GNOME Shell
also needs a system bus with `org.freedesktop.login1`; the script starts a private one with the `logind` template of
`python3-dbusmock`.

## KDE (KWin)

`kwin_wayland --virtual` works for the accessibility tree and for input. `.github/scripts/headless-kwin.sh` starts it on
a private virtual monitor, with the [permission variables](compositor-setup.md#kde-desktop-file) for tests set:

```bash
dbus-run-session -- .github/scripts/headless-kwin.sh <command...>
```

Install `kwin-common` too, which holds KWin's plugins. In a container KWin needs `--cap-add=SYS_NICE`. Screenshots and
the screen stream need KWin to render to an image, which takes an OpenGL context, so they do not work in GPU-less
containers. The first window is centered on the screen, as in Mutter.

## Containers

`docker/Dockerfile` builds a test image with GNOME Shell, GNOME Calculator, Node.js and Rust (the newest Ubuntu LTS):

```bash
docker/run-in-docker.sh 'npm install && dbus-run-session -- .github/scripts/headless-gnome.sh .github/scripts/run-e2e.sh'
```

On macOS, see [Contributing](../development-container.md) for the container runtime.

## RHEL, AlmaLinux, Rocky and Fedora

These distributions run SELinux in enforcing mode, which differs from Ubuntu in two ways:

- **A private bus cannot start the accessibility bus.** `dbus-run-session` from a login shell (ssh, a CI agent) starts a
  `dbus-daemon` whose SELinux rules deny the messages to `at-spi-bus-launcher`. Activating `org.a11y.Bus` then fails with
  `Permission denied`, and the journal has `avc: denied { send_msg }` entries of `dbus-daemon`. A desktop session is not
  affected. For a headless run on a test-only machine, switch SELinux to permissive mode for the run
  (`sudo setenforce 0`, then `sudo setenforce 1`), or run Appium inside the desktop session.
- **`python3-dbusmock` is not packaged.** `headless-gnome.sh` needs it: `pip install --user python-dbusmock`.

## Newly launched apps

A starting app publishes its tree in stages. The driver waits until the node count stops changing (up to
`appium:launchTimeout`) before the session starts.
