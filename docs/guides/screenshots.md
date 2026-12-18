---
title: Screenshots
---

`getScreenshot` returns the whole screen as a base64 PNG, which also shows other windows than the ones of the
application. `getElementScreenshot` returns the area that an element covers: the origin of its window on the screen
plus its window-relative rect, widened to whole pixels. An element in a menu or popup cannot be placed on the screen
(the compositor does not know them as windows) and an element that is not entirely on the screen cannot be taken; both
fail, the first with `unsupported operation`, the second with `unable to capture screen`. The cursor is not in the
picture. Sizes are in logical pixels, so on a scaled screen the picture is as large as the logical area.

The compositor gives clients no way to read the screen, so the native helper asks for it:

- **GNOME (Mutter)** through the [extension of the driver](windows.md#gnome-shell-extension), which takes the picture
  inside GNOME Shell. The screenshot service of GNOME Shell itself refuses every client but a few of its own. An
  extension that was installed before screenshots were added does not have the method: install it again and restart the
  shell, or the command fails with `unsupported operation` and says so.
- **KDE (KWin)** through the `org.kde.KWin.ScreenShot2` service. KWin lets only a program with a desktop file that lists
  the interface in `X-KDE-DBUS-Restricted-Interfaces` use it, and the compositor has to render to an image, which a
  session without OpenGL does not (KWin then cancels the screenshot). The driver reports both as `unsupported operation`
  with the reason. This path is covered by unit tests only: the test containers have no OpenGL.

Screenshots need the [native helper](../getting-started/index.md) in a version that has them (protocol 6). Screen
recording is not implemented.
