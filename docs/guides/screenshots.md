---
title: Screenshots
---

The compositor gives clients no way to read the screen, so screenshots go through the
[native helper](../getting-started/index.md#native-helper):

- **GNOME (Mutter)** through the [driver's extension](compositor-setup.md#gnome-shell-extension), which takes the picture
  inside GNOME Shell. After an upgrade of the driver, run the extension script again and log in again, or the command
  fails with `unsupported operation` and says so.
- **KDE (KWin)** through its `org.kde.KWin.ScreenShot2` service, which needs a [desktop file](compositor-setup.md#kde-desktop-file)
  up to KWin 6.7. KWin has to render to an image, which needs an OpenGL context up to KWin 6.8, so GPU-less containers
  cannot take screenshots.

## Commands

| Command | Returns |
|--|--|
| `getScreenshot` | The whole screen as a base64 PNG, with the other windows too |
| `getElementScreenshot` | The area that the element covers: its window's origin on the screen plus its window-relative rect, widened to whole pixels |
| [`linux: screenshots`](../reference/execute-methods.md#linux-screenshots) | The area of each display, or of one |
| [`linux: windowScreenshot`](../reference/execute-methods.md#linux-windowscreenshot) | The current window with its decorations |

The cursor is not in the picture. The screen of several monitors is one picture of the area that they span, in logical
pixels; a monitor smaller than its neighbour leaves an empty gap.

- An element in a menu or popup cannot be placed on the screen: `unsupported operation`. An element without a size fails
  with `unable to capture screen`.
- An element that is not entirely on the screen: GNOME fails with the compositor's error, while KWin renders any area, so
  the part outside the screen is empty.
- An area is limited to 100,000 pixels on a side and 64 million pixels (`invalid argument`); a larger screen fails with
  `unable to capture screen`. When KWin cancels a screenshot (no OpenGL context, an area beyond the texture size, a
  window that is excluded from screenshots), the command fails with `unsupported operation`.
- A minimized window cannot be taken. KWin takes the window itself, so a window that covers it is not in the picture and
  a part off the screen is. GNOME takes the part of the screen that the window covers, so what is above it shows and a
  part off the screen is left out.

## Scale

On monitors with a scale, the size of the picture depends on the compositor. KWin gives the logical size of the area (a
window at the scale of its monitor). GNOME Shell gives the logical size times the largest scale of the monitors that
the area covers. For example, at 125% on the second of two monitors, the screen of 2560x800 is 3200x1000 on GNOME and
2560x800 on KDE, and a 92x44 element is 115x55 on GNOME and 92x44 on KDE.
