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
| Electron / Chromium | :white_check_mark: | Needs `--force-renderer-accessibility`; web views are [contexts](guides/hybrid.md) |
| Flutter, SDL, emulators | :grey_question: | Not verified |

## Features

Everything that reads the accessibility tree works on any compositor. Input, windows, screenshots and the clipboard
go through the compositor, which the optional [native helper](getting-started/index.md#native-helper) talks to. They work
on **KDE (KWin)** and on **GNOME (Mutter)** with the [driver's extension](guides/compositor-setup.md), and need the helper.

| Feature | Works without the helper | Guide |
|--|--|--|
| Launch or attach, manage the application | yes (`activateApp` needs the helper) | [Application under test](guides/app-under-test.md) |
| Element lookup, page source, attributes, state, clicks through AT-SPI actions | yes | [Locators](reference/locator-strategies.md) |
| Windows: handles, switching, size | yes | [Windows](guides/windows.md) |
| Window position and state, maximize, minimize, full screen, close | no | [Windows](guides/windows.md) |
| Keyboard input, typing into text fields | no | [Keyboard input](guides/keyboard-input.md) |
| Mouse and wheel actions | no | [Pointer input](guides/pointer-input.md) |
| Screenshots of the screen, an element, a window or a display | no | [Screenshots](guides/screenshots.md) |
| Clipboard text | no | [Clipboard](guides/clipboard.md) |
| Live screen stream (JPEG or H.264, with audio) over BiDi | no | [Screen stream](guides/screencast.md) |
| Web views of Chromium-based apps, with BiDi | yes | [Hybrid applications](guides/hybrid.md) |
| Screen recording to a file, attaching to a live session through portals | planned | |

## Limitations

- **No global coordinates on Wayland.** AT-SPI reports window-relative coordinates, so element rects are
  window-relative.
- **Window position needs KDE, X11 or the GNOME extension.** Wayland clients cannot learn where their window is. On
  GNOME without the extension the position reads `0, 0` and the commands that move or resize windows fail with
  `unsupported operation`.
- **One application under test at a time.** See [Application under test](guides/app-under-test.md).
- **Applications must expose accessibility.** An element that has no accessible object cannot be found.
