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
typed, never set. A modifier (Shift, Control, Alt, Meta) stays held until the NULL key `\uE000` or the end of the text.

## W3C Actions

`performActions` runs `key` and `none` input sources: `keyDown`, `keyUp` and `pause`. The actions of one tick of all
sources run together, and a tick lasts as long as its longest pause. Held keys stay pressed until `releaseActions` or the
end of the session. `pointer` and `wheel` sources are rejected with `unsupported operation` for now: pointer input needs the
position of the window on the screen, which the driver does not know yet.

## Limits

- Text set through AT-SPI can hold any Unicode character. Typing through the helper is limited to characters of the US
  keyboard layout, because it sends key codes and the compositor turns them into characters with the keymap of the
  session. A character that is not on that layout, or a session with another keyboard layout, is refused instead of
  typing the wrong characters.
- The helper needs a compositor that it can inject input into: GNOME (Mutter) 45 or newer, or KWin. Without one the
  commands fail with `unsupported operation` and the reason.
- Keys go to the window that has the keyboard focus, which is not necessarily the window of the application.
