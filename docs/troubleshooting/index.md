---
title: Troubleshooting
---

## Run the doctor

```bash
appium driver doctor linux
```

The required checks are Linux and the AT-SPI bus. The optional ones tell what the session offers, and a failure only
means that a feature is not available. The diagnoses only read, with two exceptions: the doctor builds the helper from
source by itself when the helper check fails (it runs `scripts/install.mjs` and needs Rust), and the session channels
check is active, see below.

| Check | What it shows |
|--|--|
| Native helper | The helper runs and speaks the protocol that the driver needs |
| Display session | The session type and display |
| Compositor | The version of GNOME Shell or KWin, and what it means: GNOME 45 for input and the versions that the extension lists (49, 50 and 51 now) for the rest, KWin 6 for windows, 6.5 for keysyms and 6.6 to type any character. These are the versions of the installed programs, and the running ones are older until you log in again after an upgrade |
| AT-SPI package | `at-spi2-core` is installed: the D-Bus service `org.a11y.Bus` (found in `XDG_DATA_DIRS`) names a bus launcher, and the registry daemon is next to it |
| KDE decoration | On KDE: KWin has a decoration theme (a plugin of `org.kde.kdecoration2` or `3` in the Qt 6 plugin directory that `qtpaths6` or `qmake6` names, or in the usual places of the distributions when neither is installed, such as Breeze). Without one, an application that draws its own title bar has it in its window, and [pointer positions](../guides/keyboard-input.md) are off by its height |
| Session environment | `XDG_RUNTIME_DIR` is a directory that you may write to, and the session bus can be found |
| GNOME extension | On GNOME: the [extension](../guides/windows.md#gnome-shell-extension) is installed, the same as the one of the driver, listed for this shell version and enabled |
| GNOME session | On GNOME: whether hot corners and animations are on, which a [session that nobody sits at](../guides/headless-sessions.md) wants off |
| KDE authorization | On KDE with a KWin before 6.7.90: a desktop file in the applications directories of the user or of `XDG_DATA_DIRS` runs this helper and lists what KWin needs to give it screenshots and input (the check cannot see the environment of KWin, so the `KWIN_*_NO_PERMISSION_CHECKS` variables of a test session count only when they are set in the shell of the doctor). If not, it says to run `appium driver run linux configure-kde-session`; the doctor does not write the file itself, since it belongs to your desktop |
| Session channels | Starts the helper and asks the compositor for input, the windows, a one-pixel screenshot and the clipboard, and shows the backend of each or why it is not available. This opens the input channel, takes a real screenshot and asks the owner of the clipboard for its data; the text is not shown. On KDE the window listing loads and unloads a KWin script. Each request may take up to 25 s |

## "DBUS_SESSION_BUS_ADDRESS is not set"

Appium was started outside the desktop session. Start it from the session, or under `dbus-run-session`.

## KDE: "KWin does not let the helper take screenshots" or "org_kde_kwin_fake_input is not offered"

Up to KWin 6.7, KWin gives screenshots and input only to a program whose desktop file asks for them. Run
`appium driver run linux configure-kde-session` in the session; it writes that file for the helper, and KWin reads it
on the next request. Run it again after the helper moved, for instance with an upgrade of the driver. See
[Headless Sessions](../guides/headless-sessions.md#a-kde-desktop-session).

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
