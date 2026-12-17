---
title: Troubleshooting
---

## Run the doctor

```bash
appium driver doctor linux
```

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
