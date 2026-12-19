---
title: Windows
---

Each top-level `frame`, `dialog`, `alert`, `file chooser` or `window` of the application is a window with its own
handle (`getWindowHandles`). Menus, popovers and tooltips are not windows.

## Scope of lookups

Until `switchToWindow` is called, lookups and the page source cover all windows. After that they cover the
current window and the transient top-level objects of the application (menus, popovers, tooltips), so that the
items of a dropdown stay findable. Set `appium:searchAllWindows` to search every window regardless. Looking up
from an element is not affected: it only searches below that element.

`getWindowHandle` reports the selected window, or the active (else the first) one if you have not selected any.
That does not narrow the lookups: only `switchToWindow` does.

A dialog that opens after `switchToWindow` is a window of its own, so its elements are not found until you
switch to it: call `getWindowHandles`, pick the new handle and `switchToWindow` to it. Close or leave it the same way.

## Window size and position

Where the compositor lets another client read and move windows, the driver can too:

- **KDE (KWin)** through a script that the native helper runs in KWin; that needs Plasma 6 and `XDG_RUNTIME_DIR`,
  where the helper puts the script files.
- **GNOME (Mutter)** through a small GNOME Shell extension of the driver, because Mutter has no window interface for
  other clients. It is [installed once](#gnome-shell-extension) and the shell loads it when it starts.

| Command | KDE (KWin), GNOME with the extension | GNOME without it, X11 |
|--|--|--|
| `getWindowRect` | The window at its position on the screen (with decorations on KDE) | The size that the toolkit reports; the position only on X11, else `0, 0` |
| `setWindowRect` | Moves and resizes | `unsupported operation` |
| `maximizeWindow`, `minimizeWindow`, `fullscreenWindow` | Done | `unsupported operation` |

`setWindowRect` takes `x`, `y`, `width` and `height` each on its own; one that is `null` stays as it is. As the
W3C spec asks, it first brings the window out of the maximized, full screen or minimized state, and the other
commands leave the state that they conflict with. The result is the rect that the window has after the application
followed, so a size below the application's minimum comes back larger than asked for. `maximizeWindow` after
`minimizeWindow` brings the window back.

The driver tells the window of the compositor from the others of the application by its title, and by its size when
several windows have one title. If it cannot, `setWindowRect` and the state commands fail with
`unsupported operation` and `getWindowRect` falls back to the toolkit. It does the same when the compositor channel
fails (the failure is logged once as a warning), so that the rect then lacks the decorations and the position. A
channel that failed is not tried again for a few seconds.

Element rects stay relative to the window that contains them.

Window geometry needs the [native helper](../getting-started/index.md), in a version that has it (protocol 3). An older
helper keeps serving keyboard input, and the window commands then fail with `unsupported operation`. A decoration that the compositor draws
(server-side) is part of the window rect, but not of the area that the toolkit reports for the window, which is
smaller by the title bar.

## GNOME Shell extension

The extension lets the native helper ask GNOME Shell for the windows, for screenshots and for the clipboard (`io.appium.LinuxDriver.Windows` on the session
bus). It lives in `native/shell-extension` of the driver, supports GNOME Shell 49, 50 and 51, and is installed with a driver script:

```bash
appium driver run linux configure-gnome-session
```

The script also switches off the hot corners and animations of the session, which a session that nobody sits at needs (see below; `--keep-settings` skips that). It copies the extension to `~/.local/share/gnome-shell/extensions` (or `$XDG_DATA_HOME/gnome-shell/extensions`)
and adds it to the enabled extensions. **GNOME Shell finds extensions only when it starts**, so log out and in again
afterwards; in a headless session, install it before the shell starts, as `.github/scripts/headless-gnome.sh` does.

`appium driver run linux configure-gnome-session -- --restore` removes it again, takes it out of the enabled extensions
and gives the settings their defaults back. The script takes these options after `--`:

| Option | Effect |
|--|--|
| `--restore` | Undoes it: removes the extension and resets hot corners and animations (each part with the option of its own: `--keep-settings`, `--keep-extension`) |
| `--keep-settings` | Leaves hot corners and animations alone, for a desktop that you also use by hand; the extension is still installed and enabled |
| `--keep-extension` | Leaves the extension alone and changes only hot corners and animations; with `--restore` it gives them back and keeps the extension |
| `--files-only` | Only copies or removes the files of the extension, and changes no setting, neither the enabled extensions nor hot corners and animations; enable it yourself, for example with `gnome-extensions enable windows@linux-driver.appium.io` |
| `--dir <path>` | Uses this extensions directory instead of the one of the user; a relative path counts from the directory of your shell |

The two parts are independent: if one fails, for example because the schema of the settings is missing in a minimal container, the other still runs, and the script exits with an error. The extension also serves while the screen is locked. If GNOME Shell has user extensions disabled (`disable-user-extensions`), the script warns, since the shell will not load it then.

While it is enabled, any program on the session bus of the user can read and move the windows of the user, take
screenshots of the screen and read and set the clipboard, which is what the extension is for; do not enable it in a session that runs untrusted programs. Without the extension the
window commands, screenshots and the clipboard fail with `unsupported operation` and the reason, and `getWindowRect` falls back to the toolkit.

A session that nobody sits at also needs hot corners and animations off, which the same script does, and
`APPIUM_LINUX_FOCUS_NEW_WINDOWS=1` in the environment of the shell: GNOME Shell does not focus windows that appear without a user action, so keys would go nowhere. The extension
then focuses new windows itself. See [Headless sessions](headless-sessions.md).
