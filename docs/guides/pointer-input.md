---
title: Pointer Input
---

W3C `pointer` and `wheel` actions of `performActions` drive the mouse, through the [native helper](../getting-started/index.md#native-helper).
The mouse and the wheel are one device, so a call has one `pointer` source and one `wheel` source, and a move or scroll
over time cannot share a tick with another action that moves the pointer (`unsupported operation`). Limits are in
[Keyboard Input](keyboard-input.md#w3c-actions).

Positions are in logical pixels and count from the window, so the compositor has to tell where the window is: KDE (KWin),
or GNOME with the [window extension](compositor-setup.md#gnome-shell-extension). Elsewhere moves fail with
`unsupported operation`, because a wrong position would click the wrong thing. Presses and releases do not need it.

## Mouse

A `pointer` source acts as a mouse (`pointerType` `mouse`, the default; `pen` and `touch` are `unsupported operation`).
`pointerDown` and `pointerUp` take `button` 0 to 4 (left, middle, right, back, forward; a higher number is
`unsupported operation`). `pointerMove` takes `x` and `y`,
an optional `duration` in milliseconds and an `origin`:

| `origin` | The move counts from |
|--|--|
| `viewport` (default) | The top-left corner of the content area of the current window, which is where element rects start |
| `pointer` | Where the last move left the pointer; before the first move, the corner of the window |
| an element | The center of the element, measured in the window that contains it |

A position that is on no monitor, including the gap beside a smaller monitor, fails with `move target out of bounds`.
A monitor at 125% scale counts as its logical size, and the monitors share one coordinate space.

A move over time goes in steps of about 16 ms, positioned by the elapsed time, and the last step is the exact target. On
KWin a press or scroll waits up to 150 ms after a move, since Qt clients miss a click that follows a move closer than
that. The origin of the window is read once per `performActions` call, so a call that moves the window itself counts
from its old position.

Limitations:

- KWin excludes the title bar that it draws from the content area. A title bar that the application draws itself (a Qt
  window in a session without a server-side decoration) is part of the window, and positions are off by its height.
- An element in a menu or popup has no window of its own for the compositor, so it is refused with `unsupported operation`.

## Wheel

A `wheel` source has `scroll` actions: `x` and `y`, `deltaX` and `deltaY` in pixels (positive to the right and down, at
most 1,000,000 each), an optional `duration` in milliseconds and an `origin` that is `viewport` (default) or an element
(`pointer` is `invalid argument`). The pointer goes to the position first, because the compositor turns the wheel under
the pointer, and it stays there. The deltas are sent as smooth scrolling; how far the content moves is up to the toolkit.

[`linux: scroll`](../reference/execute-methods.md#linux-scroll) does the same with one call.
