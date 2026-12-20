---
title: Keyboard Input
---

Text goes into an element through AT-SPI whenever the element allows it. Where it does not (typical for Chromium and
Electron), or where there is no element to address, the driver types through the [native helper](../getting-started/index.md#native-helper),
which injects key events the way a person's keyboard does. That needs GNOME (Mutter) 45 or newer, or KWin; elsewhere
the commands fail with `unsupported operation` and the reason.

## Send Keys and Clear

`setValue` (Send Keys) appends the text to an editable element. If the element refuses AT-SPI text updates, the driver
focuses it, moves the caret to the end and types the text. `clear` selects all and deletes. Before it types into an
element, the driver checks that the element took the focus, and fails with `element not interactable` otherwise.

The text may hold the [W3C special keys](https://www.w3.org/TR/webdriver/#keyboard-actions), such as `` (Enter):
then the text is always typed, never set. A modifier (Shift, Control, Alt, Meta) stays held until the NULL key ``
or the end of the text. A special key that does not exist is refused before anything is typed.

## W3C Actions

`performActions` runs `key`, `pointer`, `wheel` and `none` input sources; the [pointer input](pointer-input.md) guide
covers the mouse and the wheel. The actions of one tick of all sources run together, and a tick lasts as long as its
longest pause or timed move. Held keys and buttons stay pressed until `releaseActions` or the end of the session; `releaseActions` also forgets where
the pointer was. If a
run fails, it ends at once and releases what it pressed; keys of earlier calls stay held.

A call has at most 10,000 actions in at most 32 input sources. A pause lasts at most 5 minutes, and the pauses and moves
of one call add up to at most 10 minutes.

## Typing characters

Text set through AT-SPI can hold any Unicode character. Typing through the helper reaches the characters of the US
layout with key codes, and any other character by its keysym if the compositor allows it:

| Compositor | Characters beyond the US layout |
|--|--|
| KWin 6.6 or newer | any character |
| GNOME (Mutter) 50 or newer | any character |
| GNOME (Mutter) 45 to 49, KWin 6.5 | only those on the keyboard layout of the session, e.g. `é` on a French layout |
| KWin before 6.5 | none; the session needs the US layout |

A character that cannot be typed fails the run of text it is in, and the runs before it (the text between special keys,
and each 2,000 characters) have been typed by then. `setValue` presses Ctrl+End before it types.

A keysym cannot follow a held key (`invalid argument`), because the compositor drops the modifier or does not keep
the order. Characters of the US layout are typed by key codes and can follow a held Ctrl or Shift. On a session with
another layout, Clear and a Ctrl chord with a letter fail for that reason on GNOME and on KWin 6.6.0 to 6.6.5; KWin 6.5
and 6.6.6 or newer keep the modifier for a letter that has a key on the layout.

Keys go to the window that has the keyboard focus, which is not necessarily the window of the application.

## Security

Typing through the helper is input at the level of the compositor: it reaches whichever window has the keyboard focus
and can press any key, such as Super. It is not behind an Appium insecure feature, because it is what the driver is
for, but it means a client of the server can type into everything in the same desktop session. Run the server in an
isolated session (see [headless sessions](headless-sessions.md)) when that matters.
