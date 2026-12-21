---
title: Windows
---

Each top-level `frame`, `dialog`, `alert`, `file chooser` or `window` of the application is a window with its own
handle (`getWindowHandles`). Menus, popovers and tooltips are not windows.

## Scope of lookups

Until `switchToWindow` is called, lookups and the page source cover all windows. After that they cover the
current window and the transient top-level objects of the application (menus, popovers, tooltips), so that the
items of a dropdown stay findable. Set `appium:searchAllWindows` to search every window regardless. Looking up
from an element only searches below that element.

If the selected window closes, lookups, the page source and `getWindowHandle` fail with `no such window` until you
`switchToWindow` again.

`getWindowHandle` reports the selected window, or the active (else the first) one if you have not selected any. That
does not narrow the lookups: only `switchToWindow` does.

A dialog that opens after `switchToWindow` is a window of its own, so its elements are not found until you call
`getWindowHandles` and `switchToWindow` to the new handle. Leave it the same way.

## Closing

`closeWindow` asks the current window to close, as its close button does, and returns the handles of the windows that
remain. An application may keep the window, e.g. to ask about unsaved changes: its handle is then still in the list, and
the dialog is a new one. The window stays the current one, so `switchToWindow` to another before you go on, also to the
dialog.

Some toolkits, such as Qt, keep a closed window in the accessibility tree, hidden. The driver leaves it out until the
application shows it again.

Closing the last window usually ends the application, but not the session: `getWindowHandles` then returns an empty list,
and `linux: launchApp` starts the application again. End the session with `deleteSession` as usual. WebdriverIO rejects
`closeWindow` with "All window handles were removed" when the list is empty, although the window was closed.

It needs the same access to the compositor as [window size and position](#window-size-and-position). After an update of
the driver on GNOME, install the extension again and log in again, as the shell keeps the old one until then.

## Window size and position

The compositor has to let the driver read and move windows, which needs the [native helper](../getting-started/index.md#native-helper)
and, on GNOME, the [driver's extension](compositor-setup.md#gnome-shell-extension). KDE needs Plasma 6 and `XDG_RUNTIME_DIR`.

| Command | KDE, or GNOME with the extension | GNOME without it, X11 |
|--|--|--|
| `getWindowRect` | The window at its position on the screen (with decorations on KDE) | The size that the toolkit reports; the position only on X11, else `0, 0` |
| `setWindowRect` | Moves and resizes | `unsupported operation` |
| `maximizeWindow`, `minimizeWindow`, `fullScreenWindow` | Done | `unsupported operation` |
| `closeWindow` | Done | `unsupported operation` |

`setWindowRect` takes whole numbers `x`, `y`, `width` and `height` (at least 1) each on its own; one that is `null` stays
as it is. As the W3C spec
asks, it first brings the window out of the maximized, full screen or minimized state. The result is the rect after the
application followed, so a size below the application's minimum comes back larger. `maximizeWindow` after
`minimizeWindow` brings the window back.

A window that the application has hidden is not on the screen: these commands, `closeWindow`, window and element
screenshots, pointer moves, scrolls and `linux: activateApp` fail with `no such window`. `linux: activateApp` without
parameters does so for a hidden window that you chose with `switchToWindow`, even if another one is shown: switch to that
one first.

The driver tells the window of the compositor from the others of the application by its title, and by its size when
several windows share one (a single window of the application is used whatever its title). If it cannot, `setWindowRect`
and the state commands fail with `unsupported operation`, and so do the pointer moves, scrolls and element screenshots,
which need the window's position. If the compositor channel fails (logged once as a warning), the first command fails
with the error, the following ones with `unsupported operation` for a few seconds, and `getWindowRect` falls back to the
toolkit, so the rect lacks the decorations and the position.

Element rects stay relative to the window that contains them.
