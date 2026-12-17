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

`getWindowRect` always reports the size. The position is the screen position that the toolkit reports, which is
only meaningful on X11. Wayland clients cannot learn where their window is, so it reads `0, 0` there. Element
rects are relative to the window that contains them.
