---
title: Troubleshooting
---

## Run the doctor

```bash
appium driver doctor linux
```

The required checks are Linux and the AT-SPI bus. The optional ones tell what the session offers; none of them
changes anything, and a failure only means that a feature is not available:

| Check | What it shows |
|--|--|
| Native helper | The helper runs and speaks the protocol that the driver needs; the fix builds it from source |
| Display session | The session type and display |
| Session environment | `XDG_RUNTIME_DIR` is a directory that you may write to, and the session bus can be found |
| Compositor | The version of GNOME Shell or KWin, and what it means: GNOME 45 for input, 50 for the extension, KWin 6 for windows, 6.6 to type any character |
| Channels | Asks the helper for input, windows, a one-pixel screenshot and the clipboard, and shows the backend of each or why it is not available. The clipboard is read, not shown |
| GNOME extension | On GNOME: the [extension](../guides/windows.md#gnome-shell-extension) is installed, as new as the one of the driver, and enabled |
| GNOME session | On GNOME: whether hot corners and animations are on, which a [session that nobody sits at](../guides/headless-sessions.md) wants off |

## "DBUS_SESSION_BUS_ADDRESS is not set"

Appium was started outside the desktop session. Start it from the session, or under `dbus-run-session`.

## "did not appear on the AT-SPI bus"

The app crashed, is slow, or does not expose accessibility. Use `linux: listApplications` to see what is
registered. Qt apps need `QT_ACCESSIBILITY=1` (set for launched apps). Electron apps need
`--force-renderer-accessibility` in `appium:arguments`.

## The session starts, but the tree has only a window

Typical for Chromium/Electron without `--force-renderer-accessibility`. See
[Accessibility Setup](../guides/accessibility-setup.md).

## Clicks fail with "exposes no AT-SPI action"

The widget has no accessibility action. On KDE and on GNOME with the [window extension](../guides/windows.md#gnome-shell-extension), click it with a W3C pointer action, see [Keyboard input](../guides/keyboard-input.md#mouse); that needs the native helper.

## State read right after a click is stale

AT-SPI actions are queued in the application's main loop; the click command returns before the app has handled
it. Wait for the expected state in your test (for example with a `waitUntil`), or set `appium:clickSettleDelay`.

## "Unknown or expired element id"

The driver remembers at most 10,000 found elements per session, to keep its memory use bounded. When the limit is
reached, the least recently used ones are forgotten. Find the element again instead of holding on to its id.
