---
title: Compositor Setup
---

Wayland clients cannot read or move windows, grab the screen or inject input on their own, so the
[native helper](../getting-started/index.md#native-helper) asks the compositor. Each compositor needs some setup:

| | KDE (KWin 6) | GNOME (Mutter 45+) |
|--|--|--|
| Keyboard input and button presses | [Desktop file](#kde-desktop-file), up to KWin 6.7 | Nothing |
| Pointer moves and the wheel (they need the window position) | The desktop file | The [driver's extension](#gnome-shell-extension) |
| Window geometry and state | Nothing | The [driver's extension](#gnome-shell-extension) |
| Screenshots | [Desktop file](#kde-desktop-file), up to KWin 6.7 | The extension |
| Clipboard | Nothing | The extension |
| Monitor list | Nothing | Nothing |

Without the setup the commands fail with `unsupported operation` and the reason. `appium driver doctor linux` checks it.

## GNOME Shell extension

Mutter has no interface for other clients, so the driver ships a small GNOME Shell extension
(`native/shell-extension`, for GNOME Shell 49, 50 and 51; other versions are not loaded). The helper asks it for the windows, screenshots and the
clipboard over the session bus. Install it once:

```bash
appium driver run linux configure-gnome-session
```

The script copies the extension to `~/.local/share/gnome-shell/extensions`, enables it and switches off the hot
corners and animations of the session, which a session that nobody sits at needs: a pointer at the top-left corner
opens the overview and swallows the first click, and moving windows are hit in the wrong place. **GNOME Shell loads
extensions only when it starts**, so log in again afterwards, or install the extension before the shell starts in a
[headless session](headless-sessions.md#gnome-mutter). After an upgrade of the driver, run the script again to get
new extension features.

| Option | Effect |
|--|--|
| `--restore` | Remove the extension and give hot corners and animations their defaults back |
| `--keep-settings` | Leave hot corners and animations alone, for a desktop that you also use by hand |
| `--keep-extension` | Change only hot corners and animations |
| `--files-only` | Only copy or remove the extension files, and change no setting; enable it yourself with `gnome-extensions enable windows@linux-driver.appium.io` |
| `--dir <path>` | Use this extensions directory (a relative path counts from your shell's directory) |

The extension and the settings are independent: if one fails, the other still runs and the script exits with an error.

!!! warning

    While the extension is enabled, any program on the session bus of the user can read and move the windows, take
    screenshots and read and set the clipboard. Do not enable it in a session that runs untrusted programs.

A session that nobody sits at also needs `APPIUM_LINUX_FOCUS_NEW_WINDOWS=1` in the environment of GNOME Shell, which
makes the extension focus new windows. GNOME Shell leaves them unfocused otherwise, and keys go nowhere.

## KDE desktop file

Up to KWin 6.7, KWin offers input, screenshots and screen casts only to a program whose desktop file asks for them. In
a desktop session, write that file for the helper:

```bash
appium driver run linux configure-kde-session        # `-- --restore` removes the files again
```

It writes `~/.local/share/applications/appium-linux-helper.desktop`, and `appium-linux-streamer.desktop` next to it
for the [screen stream](screencast.md) if the streamer is installed. KWin reads them on the next request, so the
session need not restart. The files name the resolved path of the helper and the streamer (`APPIUM_LINUX_HELPER`, a
local build, or the prebuilt one; `--helper <path>` and `--streamer <path>` name others), so run the script again when
one moves, for example after an upgrade of the driver. `--dir <path>` writes the files elsewhere.

Every program that runs that executable gets the same trust, so use it on a session that runs nothing untrusted. Unlike
the GNOME script, it changes no setting of the desktop.

A session that is started only for tests can skip the files by setting `KWIN_WAYLAND_NO_PERMISSION_CHECKS=1` and
`KWIN_SCREENSHOT_NO_PERMISSION_CHECKS=1` in the environment of KWin, as `.github/scripts/headless-kwin.sh` does. Later
KWin versions drop the variables and restrict only sandboxed clients.

KDE also wants a decoration theme (such as Breeze). Without one, an application that draws its own title bar has it
inside its window, and pointer positions are off by its height.
