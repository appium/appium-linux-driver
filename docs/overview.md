---
hide:
  - navigation

title: Overview
---

The Linux driver is an Appium driver for black-box automated testing of Linux desktop applications.

## How It Works

The driver connects to the **AT-SPI2 accessibility bus** of the user session, launches (or attaches to) the
application and exposes its accessibility tree as an XML document. Locators are evaluated against that
document, and elements are driven through AT-SPI actions. Because it relies on accessibility only, the same
driver works for any toolkit that implements AT-SPI, on any compositor.

| Toolkit | Accessibility | Notes |
|--|--|--|
| GTK 3 / GTK 4 | :white_check_mark: | GTK 4 ids come from the widget's buildable id, e.g. `calc_7_button` |
| Qt 5 / Qt 6 | :white_check_mark: | Needs `QT_ACCESSIBILITY=1`; set by the driver for launched apps |
| Electron / Chromium | :white_check_mark: | Needs `--force-renderer-accessibility` in `appium:arguments`; web views are [contexts](guides/hybrid.md) |
| Flutter, SDL, emulators | :grey_question: | Not verified |

## Display Servers and Desktops

The accessibility tree does not depend on the display server, so lookups work on X11 and Wayland, and on
GNOME and KDE. Input and capture do depend on the compositor. They are implemented by the native helper
and are planned for Mutter (GNOME) first and KWin (KDE) second.

## Status

| Capability | State |
|--|--|
| Session start: launch or attach, wait for the app | :white_check_mark: |
| [Application under test](guides/app-under-test.md): `linux: launchApp`, `activateApp`, `terminateApp`, `queryAppState`, a session without an app, `noReset` | :white_check_mark: `activateApp` needs the window channel (KDE, GNOME with the extension) and the native helper |
| Element lookup (`xpath`, `id`, `accessibility id`, `name`, `class name`, `-linux predicate string`, `-linux class chain`), page source | :white_check_mark: |
| Element text, attributes, state, window-relative rect, the focused element (`getActiveElement`) | :white_check_mark: |
| Click through AT-SPI actions | :white_check_mark: |
| Window handles, switching windows, window size | :white_check_mark: |
| Window position, `setWindowRect`, maximize, minimize, full screen | :white_check_mark: on KDE and on GNOME with the [extension](guides/windows.md#gnome-shell-extension), needs the native helper |
| Keyboard input, W3C key actions, typing into text fields | :construction: needs the native helper |
| W3C pointer and wheel actions (mouse), `linux: scroll` | :white_check_mark: on KDE and on GNOME with the extension, needs the native helper |
| Screenshots of the screen, of an element and of each display (`linux: screenshots`) | :white_check_mark: on GNOME with the extension (needs the native helper); on KDE through KWin's screenshot service, not tested in CI, see [Screenshots](guides/screenshots.md) |
| Monitors with position and scale (`linux: listDisplays`) | :white_check_mark: on KDE and GNOME, needs the native helper |
| Clipboard text (`linux: setClipboard`, `linux: getClipboard`) | :white_check_mark: on KDE (data-control) and on GNOME with the extension, needs the native helper, see [Clipboard](guides/clipboard.md) |
| Live screen stream as JPEG pictures over BiDi (`linux: startMediaStream`) | :white_check_mark: through PipeWire on KDE and GNOME (the optional streamer), else as screenshots (needs the native helper); see [Screen stream](guides/screencast.md) |
| Screen recording to a file, video (H.264) streams | :construction: planned |
| Web view contexts of Chromium-based apps (Electron, Chrome, CEF) through Chromedriver, with their BiDi events | :white_check_mark: see [Hybrid applications](guides/hybrid.md) |
| Attaching to a live, logged-in session through portals | :construction: planned |

## Limitations

- **No global coordinates on Wayland.** AT-SPI reports window-relative coordinates, so element rects are
  window-relative.
- **Window position and changes need KDE, X11 or the GNOME extension.** Wayland clients cannot learn where their
  window is, and Mutter gives them no way to ask. On KDE (KWin) the native helper reads and changes windows; on GNOME it
  does so through the [extension](guides/windows.md#gnome-shell-extension) of the driver, which you install once. On
  GNOME without it `getWindowRect` has the right size, the position reads `0, 0`, and `setWindowRect`,
  `maximizeWindow`, `minimizeWindow` and `fullscreenWindow` fail with `unsupported operation`.
- **One application under test at a time.** Pass `appium:appPath` to launch it, or `appium:processId` to attach; see [Application under test](guides/app-under-test.md) to change it during the session.
- **Applications must expose accessibility.** An element that has no accessible object cannot be found.
