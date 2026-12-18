---
title: Screenshots
---

`getScreenshot` returns the whole screen as a base64 PNG, which also shows other windows than the ones of the
application. `getElementScreenshot` returns the area that an element covers: the origin of its window on the screen
plus its window-relative rect, widened to whole pixels. An element in a menu or popup cannot be placed on the screen
(the compositor does not know them as windows) and an element that is not entirely on the screen cannot be taken; both
fail, the first with `unsupported operation`, the second with `unable to capture screen` (KDE) or the compositor's own error. The cursor is not in the
picture. Sizes are in logical pixels, so on a scaled screen the picture is as large as the logical area.

The compositor gives clients no way to read the screen, so the native helper asks for it:

- **GNOME (Mutter)** through the [extension of the driver](windows.md#gnome-shell-extension), which takes the picture
  inside GNOME Shell. The screenshot service of GNOME Shell itself refuses every client but a few of its own. An
  extension that was installed before screenshots were added does not have the method: install it again and restart the
  shell, or the command fails with `unsupported operation` and says so.
- **KDE (KWin)** through its screenshot service: `org.kde.KWin.ScreenShot3` where KWin has it (6.8 and later),
  `org.kde.KWin.ScreenShot2` otherwise. KWin has to render to an image, which needs OpenGL (a render device from
  KWin 6.8): without it KWin cancels the screenshot, and the driver reports `unsupported operation` with that reason.
  Up to KWin 6.7 KWin also lets only a program with a desktop file that lists `org.kde.KWin.ScreenShot2` in
  `X-KDE-DBUS-Restricted-Interfaces` use the service; later versions have no such restriction. This path is covered by
  unit tests only: the test containers have no OpenGL.

## Window screenshots

`linux: windowScreenshot` takes the current window with its decorations (see [execute methods](../reference/execute-methods.md#linux-windowscreenshot)).
KWin takes the window itself, so a window that covers it is not in the picture and a part that is off the screen is
there. On GNOME the part of the screen that the window covers is taken, so what is above the window shows and a part
off the screen is left out. A minimized window cannot be taken.

Screenshots need the [native helper](../getting-started/index.md) in a version that has them (protocol 6). Screen
recording is not implemented.
