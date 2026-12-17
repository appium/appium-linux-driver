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

Where the compositor lets another client read and move windows, the driver can too. That is **KDE (KWin)** today,
through a script that the native helper runs in KWin; that needs Plasma 6 and `XDG_RUNTIME_DIR`, where the helper puts
the script files. **GNOME's Mutter has no such interface**, so there only the
reading falls back to the toolkit.

| Command | KDE (KWin) | GNOME (Mutter), X11 |
|--|--|--|
| `getWindowRect` | The window with its decorations, at its position on the screen | The size that the toolkit reports; the position only on X11, else `0, 0` |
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
