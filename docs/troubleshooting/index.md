---
title: Troubleshooting
---

## Run the doctor

```bash
appium driver doctor linux
```

The required checks are Linux and the AT-SPI bus. The optional ones tell what the session offers, and a failure only
means that a feature is not available. The checks only read, except that the session channels check starts the helper
and asks the compositor. If the helper check fails, the doctor offers to build the helper from source (needs Rust).

| Check | What it shows |
|--|--|
| Native helper | The helper runs and speaks the protocol that the driver needs |
| Display session, Session environment | The session type, display, `XDG_RUNTIME_DIR` and the session bus |
| Compositor | The version of GNOME Shell or KWin, and which features it allows (KWin 6 or newer, 6.5 for keysyms, 6.6 to type any character; GNOME 45 for input and the Shell versions that the extension lists for the rest). These are the installed versions; the running ones are older until you log in again after an upgrade |
| AT-SPI package | `at-spi2-core` is installed |
| GNOME extension, GNOME session | The [extension](../guides/compositor-setup.md#gnome-shell-extension) is installed, listed for this shell version and enabled; hot corners and animations are off |
| KDE authorization, KDE decoration | The [desktop file](../guides/compositor-setup.md#kde-desktop-file) is in place (it says to run `configure-kde-session` if not), and KWin has a decoration theme |
| Screen stream | The streamer runs, and which compositor it can stream, or why it cannot |
| Screen video | The streamer finds [OpenH264](../guides/screencast.md#openh264), which H.264 video needs, or what to install |
| Screen video sound | The streamer finds FDK AAC, which the [audio track](../guides/screencast.md#audio) needs, or what to install |
| Session channels | Asks the compositor for input, windows, a one-pixel screenshot and the clipboard, and shows the backend of each or why it is not available. The clipboard text is not shown. Each request may take up to 25 s |

## "DBUS_SESSION_BUS_ADDRESS is not set"

Appium was started outside the desktop session. Start it from the session, or under `dbus-run-session`.

## KDE: "KWin does not let the helper take screenshots" or "org_kde_kwin_fake_input is not offered"

Up to KWin 6.7, KWin gives screenshots and input only to a program whose desktop file asks for them. Run
`appium driver run linux configure-kde-session` in the session, and again after the helper moved. See
[Compositor Setup](../guides/compositor-setup.md#kde-desktop-file).

## "The screen cannot be streamed" for `kind: video`

[Video](../guides/screencast.md#video) has no fallback to screenshots. The rest of the message, and
`videoUnavailable` of `linux: getMediaStreamCapabilities`, say why:

- **"OpenH264 is not installed"** or **"cannot make an encoder"**: install [OpenH264](../guides/screencast.md#openh264);
  the second comes from `noopenh264`, a stand-in without a codec.
- **"The streamer is not installed"**, or a reason of the compositor: see
  [how the pictures are made](../guides/screencast.md#how-the-pictures-are-made).
- With `audio: true`, **"FDK AAC is not installed"**: install [FDK AAC](../guides/screencast.md#audio).
- With `audio: true`, **"cannot record the sound: no target node available"**: the session has no audio output. A
  headless one can have a null sink, as `.github/scripts/headless-gnome.sh` of the driver makes.

## "did not appear on the AT-SPI bus"

The app crashed, is slow, or does not expose accessibility. Use `linux: listApplications` to see what is
registered. Qt apps need `QT_ACCESSIBILITY=1` (set for launched apps). Electron apps need
`--force-renderer-accessibility` in `appium:arguments`.

## The session starts, but the tree has only a window

Typical for Chromium/Electron without `--force-renderer-accessibility`. See
[Accessibility Setup](../guides/accessibility-setup.md).

## Clicks fail with "exposes no AT-SPI action"

The widget has no accessibility action for a click. In GTK 4 this goes for labels, text views, windows and the rows of
list views: they only offer commands such as `clipboard.copy` or `window.close`, which the driver does not run. A tree
row without an arrow is the same: the driver runs `listitem.toggle-expand` only for a row that GTK marks as expandable.
GTK can keep that mark on a row widget it reuses after scrolling. A click on such a row reports success and does
nothing.

On KDE and on GNOME with the [extension](../guides/compositor-setup.md#gnome-shell-extension), click it with a W3C pointer action, see [Pointer input](../guides/pointer-input.md#mouse); that needs the native helper.

## Clicks fail with "the AT-SPI action ... failed"

The application rejected the click, for example because the element is disabled (GTK 4 does this). Wait until the
element is enabled before clicking it. Note that some toolkits, such as GTK 3, report success for a disabled element
and do nothing.

## State read right after a click is stale

AT-SPI actions are queued in the application's main loop; the click command returns before the app has handled
it. Wait for the expected state in your test (for example with a `waitUntil`), or set `appium:clickSettleDelay`.

## "Unknown or expired element id"

The driver remembers at most 10,000 found elements per session, to keep its memory use bounded. When the limit is
reached, the least recently used ones are forgotten. Find the element again instead of holding on to its id.
