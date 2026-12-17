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

`performActions` runs `key` and `none` input sources: `keyDown`, `keyUp` and `pause`. The actions of one tick of all
sources run together, and a tick lasts as long as its longest pause. Held keys stay pressed until `releaseActions` or the
end of the session. If a run fails, the keys that it pressed are released; keys of earlier calls stay held. A pause lasts
at most 5 minutes, the pauses of one call add up to at most 10 minutes, and a call has at most 10,000 actions.
`pointer` and `wheel` sources are rejected with `unsupported operation` for now: pointer input needs the position of the
window on the screen, which the driver does not know yet.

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
