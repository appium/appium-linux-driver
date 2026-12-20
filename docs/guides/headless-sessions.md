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

A bare Mutter is enough for the AT-SPI commands and for input. It has no window interface, so window position,
`setWindowRect` and pointer moves need GNOME Shell with the [window extension](windows.md#gnome-shell-extension) of the
driver instead:

```bash
appium driver run linux configure-gnome-session          # once, before the shell starts
APPIUM_LINUX_FOCUS_NEW_WINDOWS=1 gnome-shell --headless --wayland --no-x11 \
  --virtual-monitor 1280x800 --wayland-display wayland-0 &
```

`.github/scripts/headless-gnome.sh` in the repository does this and waits for the extension. GNOME Shell needs a few
things in a session that nobody sits at:

- A system bus with `org.freedesktop.login1`, which a container lacks: a private bus and the `logind` template of
  `python3-dbusmock` stand in for it.
- **Hot corners and animations switched off**, because a pointer that starts at the top left corner opens the overview,
  which swallows the first click, and windows that still animate are hit at the wrong place. The same driver script,
  `appium driver run linux configure-gnome-session`, sets both (`-- --restore` removes the extension and gives them
  their defaults back; `-- --keep-extension` changes only the settings). They are settings of the user, so run it in the session that is meant for automation.
- `APPIUM_LINUX_FOCUS_NEW_WINDOWS=1` in the environment of the shell, which makes the extension focus every new
  window, since the shell leaves windows unfocused that nobody opened.

## RHEL, AlmaLinux, Rocky and Fedora

These distributions run SELinux in enforcing mode, and two things differ from Ubuntu:

- **A private bus cannot start the accessibility bus.** `dbus-run-session` from a login shell (ssh, a CI agent) starts a
  `dbus-daemon` whose SELinux rules deny the messages between your shell (`unconfined_t`) and `at-spi-bus-launcher`
  (`gnome_atspi_t`). The activation of `org.a11y.Bus` then fails with `Permission denied`, and the journal has
  `avc: denied { send_msg }` entries of `dbus-daemon`; nothing shows in `ausearch -m avc`. A desktop session is not
  affected, since its bus is the one of the user's systemd. For a headless run on a machine that is only for tests,
  switch SELinux to permissive mode for the time of the run (`sudo setenforce 0`, and `sudo setenforce 1` afterwards), or
  run Appium inside the desktop session.
- **`python3-dbusmock` is not packaged.** `.github/scripts/headless-gnome.sh` needs it for the logind mock: install it with
  `pip install --user python-dbusmock`.

The distro's Rust (`dnf install rust cargo`) builds the helper, and GNOME Shell 49 of RHEL 10.3 loads the
[window extension](windows.md#gnome-shell-extension).

## Containers

`docker/Dockerfile` builds a test image with GNOME Shell, GNOME Calculator, Node.js and Rust (the newest Ubuntu LTS).

```bash
export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock   # when using Colima on macOS
docker/run-in-docker.sh 'npm install && npm test'
docker/run-in-docker.sh 'npm install && dbus-run-session -- .github/scripts/headless-gnome.sh .github/scripts/run-e2e.sh'
```

The image runs natively on Apple Silicon.

## KDE (KWin)

`kwin_wayland --virtual` works for the accessibility tree and for input. `.github/scripts/headless-kwin.sh` starts it on a
private virtual monitor, like `headless-gnome.sh` does for Mutter:

```bash
dbus-run-session -- .github/scripts/headless-kwin.sh <command...>
```

Install `kwin-common` as well, which holds KWin's plugins. KWin needs the `SYS_NICE` capability in a container
(`--cap-add=SYS_NICE`). Screenshots on KDE need KWin to render to an image (an OpenGL context in every release up to 6.8) and are not available in GPU-less containers; see [Screenshots](screenshots.md).

Input goes through KWin's `org_kde_kwin_fake_input` protocol. KWin 6.0 to 6.7 offers that protocol only to a
trusted client, so the helper reports that the interface is not offered otherwise. A session that is started for tests
sets `KWIN_WAYLAND_NO_PERMISSION_CHECKS=1`, as the script does (and `KWIN_SCREENSHOT_NO_PERMISSION_CHECKS=1` for screenshots, which KWin 6.0 to 6.7 restricts the same way). Later KWin versions drop the variable and restrict only sandboxed clients.

### A KDE desktop session

A desktop session of a user is not set up that way. KWin trusts a program there only through its desktop file, which
has to list `org_kde_kwin_fake_input` in `X-KDE-Wayland-Interfaces` (input) and `org.kde.KWin.ScreenShot2` in
`X-KDE-DBUS-Restricted-Interfaces` (screenshots). The driver script writes that file for the helper:

```bash
appium driver run linux configure-kde-session        # `-- --restore` removes the file again
```

It writes `~/.local/share/applications/appium-linux-helper.desktop`, and next to it `appium-linux-streamer.desktop` for the streamer of the [screen stream](screencast.md) if there is one (it lists `zkde_screencast_unstable_v1`, which KWin offers to no other program). The `Exec` of the helper's file is the resolved path of the helper
(`APPIUM_LINUX_HELPER`, the build in `native/target/release` or the prebuilt one; `--helper <path>` names another). A relative `--helper` or `--dir` counts from the directory of your shell, not from the install directory of the driver, where `appium driver run` starts the script. A helper path with a double quote or a control character is refused, since KWin cannot read it back.
KWin reads it on the next request, so the session need not restart. `appium driver doctor linux` checks that it is in place and names the script if not. Run the script again when the helper moves, such
as after an upgrade of the driver. Every program that runs that executable gets the same trust, so use it on a session
that runs nothing untrusted. Unlike the GNOME script, it changes no setting of the desktop: the screen corners of a
default Plasma do nothing, and animations did not get in the way of the tests.

The first window of a headless KWin session is centered on the screen, as in Mutter. Qt clients miss a click
that follows a pointer move within about 100 ms, so the helper waits before a press.

## Newly launched apps

A starting app publishes its tree in stages. The driver waits until the node count stops changing (up to
`appium:launchTimeout`) before the session starts.
