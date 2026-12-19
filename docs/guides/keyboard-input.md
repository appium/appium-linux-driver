---
title: Keyboard Input
---

Text goes into an element through AT-SPI whenever the element allows it. Where it does not (typical for Chromium and
Electron), or where there is no element to address, the driver types through the [native helper](../getting-started/index.md),
which injects key events the way a person's keyboard does.

## Send Keys and Clear

`setValue` (Send Keys) appends the text to an editable element. If the element refuses AT-SPI text updates, the driver
focuses it, moves the caret to the end and types the text. `clear` selects all and deletes. The text may hold the
[W3C special keys](https://www.w3.org/TR/webdriver/#keyboard-actions), such as `\uE007` (Enter): then the text is always
typed, never set. A modifier (Shift, Control, Alt, Meta) stays held until the NULL key `\uE000` or the end of the text; one that an
earlier `performActions` holds stays held. A special key that does not exist is refused before anything is typed.

## W3C Actions

`performActions` runs `key`, `pointer`, `wheel` and `none` input sources: `keyDown`, `keyUp`, the mouse and wheel actions below and `pause`.
The actions of one tick of all sources run together, and a tick lasts as long as its longest pause or timed move. Held
keys and buttons stay pressed until `releaseActions` or the end of the session; `releaseActions` also forgets where the pointer was. If a run fails, it ends at once (a move that takes time stops where it is), and the keys and buttons that
it pressed are released; those of earlier calls stay held. A pause lasts at most 5 minutes, the pauses and moves of one
call add up to at most 10 minutes, and a call has at most 10,000 actions in at most 32 input sources.

### Mouse

A `pointer` source acts as a mouse (`pointerType` `mouse`, the default; `pen` and `touch` are `unsupported operation`),
and a call has one such source, since there is one mouse. `pointerDown` and `pointerUp` take `button` 0 to 4 (left,
middle, right, back, forward; a higher number is `unsupported operation`); a press of a button that is down and a
release of one that is up do nothing. `pointerMove` takes numbers `x` and `y` (fractions are passed on), an optional
`duration` in milliseconds and an `origin`. A move over time goes in steps of about 16 ms, positioned by the elapsed
time, so a slow compositor gets fewer steps and the move still ends on time. The steps are whole pixels and a step that
stays where the pointer is is not sent; the last one is the exact target:

| `origin` | The move counts from |
|--|--|
| `viewport` (default) | The top-left corner of the content area of the current window, which is where element rects start |
| `pointer` | Where the last move left the pointer; before the first move, the corner of the window |
| an element | The center of the element, measured in the window that contains it (not necessarily the current one) |

A position that is on no monitor fails with `move target out of bounds`, also one in the gap beside a smaller
monitor, where the compositor would move the pointer to the nearest edge. All positions are logical pixels, so a monitor
at 125% scale counts as its logical size, and the monitors share one coordinate space. Where the window is on the screen comes from the
compositor, so pointer moves need KDE (KWin) or GNOME with the [window extension](windows.md#gnome-shell-extension); elsewhere they fail with `unsupported operation` and the reason, because a
wrong position would click the wrong thing. Presses and releases do not need it. KWin excludes the title bar that it
draws from the content area; a title bar that the application draws itself (a Qt window in a session without a
server-side decoration, such as KWin without a decoration theme) is part of the window for KWin, and positions are off by its height. An element in a menu or popup has no window of its
own for the compositor, so it is refused with `unsupported operation`.

### Wheel

A `wheel` source has `scroll` actions: `x` and `y` (numbers), `deltaX` and `deltaY` in pixels (positive to the right and
down, at most 1,000,000 each), an optional `duration` in milliseconds and an `origin` that is `viewport` (default) or an
element; `pointer` is `invalid argument` for a wheel. The pointer goes to the position first, in the way of a pointer
move, because the compositor turns the wheel under the pointer, and it stays there. The deltas are sent as smooth
(pixel) scrolling. A scroll over a duration goes in the steps of a pointer move, and the sum of the steps is the
delta; a step below 1/256 px, which KWin would round away, is carried to the next, and a delta over 100,000 px
on an axis is sent in several requests. How far the content moves for a delta is up to the toolkit and its settings: GTK 4 scrolls by what it is sent,
others may scale it. A call has one wheel source, and the wheel needs the window origin like the pointer
([Mouse](#mouse)). The pointer and the wheel are one mouse, so a move or scroll over time cannot share a tick with
another action that moves the pointer (`unsupported operation`); a scroll over time can run next to a button press or a pause.

`linux: scroll` ([Execute methods](../reference/execute-methods.md#linux-scroll)) does the same with one call.

## Security

Typing through the helper is input at the level of the compositor: it reaches whichever window has the keyboard focus
and can press any key, such as Super. It is not behind an Appium insecure feature, because it is what the driver is
for, but it means a client of the server can type into everything that runs in the same desktop session. Run the
server in an isolated session (see [headless sessions](headless-sessions.md)) when that matters. Before it types into
an element, the driver checks that the element took the focus, and it fails with `element not interactable` otherwise.

## Limits

- Text set through AT-SPI can hold any Unicode character. Typing through the helper reaches the characters of the US
  keyboard layout with key codes, and any other character by its keysym, if the compositor allows it:

  | Compositor                 | Characters beyond the US layout                                                        |
  | -------------------------- | -------------------------------------------------------------------------------------- |
  | KWin 6.6 or newer          | any character                                                                          |
  | GNOME (Mutter) 50 or newer | any character: the helper gives the characters scratch keys for the time of the text   |
  | GNOME (Mutter) 45 to 49    | only the characters on the keyboard layout of the session, e.g. `é` on a French layout |
  | KWin 6.5                   | only the characters on the keyboard layout of the session                              |
  | KWin before 6.5            | none; the session needs the US layout                                                  |

  A character that cannot be typed makes the whole text fail before anything is typed. A session with another keyboard
  layout types its characters by keysym where that works, and is refused where it does not.

- A keysym cannot follow a held key (`invalid argument`): a character beyond the keyboard layout drops it, KWin 6.6.0
  to 6.6.5 drops it for the characters of the layout too, and Mutter takes keysyms and key codes on different
  channels, so the order is not kept. Characters of the US layout are typed by key codes and can follow a held Ctrl or
  Shift. On a session with another layout, Clear and a Ctrl chord with a letter fail for that reason, except on KWin
  6.5, 6.6.6 or newer.
- The helper needs a compositor that it can inject input into: GNOME (Mutter) 45 or newer, or KWin. Without one
  `performActions`, `setValue` and `clear` fail with `unsupported operation` and the reason.
- Keys go to the window that has the keyboard focus, which is not necessarily the window of the application.
