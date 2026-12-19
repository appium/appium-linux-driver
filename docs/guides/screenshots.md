---
title: Screenshots
---

`getScreenshot` returns the whole screen as a base64 PNG, which also shows other windows than the ones of the
application. `getElementScreenshot` returns the area that an element covers: the origin of its window on the screen
plus its window-relative rect, widened to whole pixels. [`linux: screenshots`](../reference/execute-methods.md#linux-screenshots)
returns the area of each display, or of one, which follows the scale as below. The cursor is not in the picture.

- An element in a menu or popup cannot be placed on the screen (the compositor does not know it as a window): the
  command fails with `unsupported operation`. An element without a size fails with `unable to capture screen`.
- An element that is not entirely on the screen differs by compositor. On GNOME the extension refuses an area that is
  not inside the screen, and the command fails with the compositor's error. KWin renders any area, so on KDE the
  picture has the size of the element and the part outside the screen is empty.
- The size of the picture follows the scale of the monitors differently. KWin gives the logical size of the area for
  the screen and for an area, but a window at the scale of its monitor. GNOME Shell gives the logical size times the
  largest scale of the monitors that the area covers, also for a window (its frame, clipped to the screen). At 125% on the second of
  two monitors the whole screen of 2560x800 is 3200x1000, an area on the first monitor keeps its size, and a 92x44
  element is 115x55 on the second monitor and 92x44 on the first (KWin: 92x44 on both). A window of 500x600 is 625x750 on the
  second monitor, and on GNOME also when it reaches onto both. Tested at 100% and 125%.
- The screen of several monitors is one picture of the area that they span, in logical pixels. A monitor that is
  smaller than its neighbour leaves an empty gap, which is on no monitor.

The compositor gives clients no way to read the screen, so the native helper asks for it:

- **GNOME (Mutter)** through the [extension of the driver](windows.md#gnome-shell-extension), which takes the picture
  inside GNOME Shell. The screenshot service of GNOME Shell itself refuses every client but a few of its own. An
  extension that was installed before screenshots were added does not have the method: run `appium driver run linux configure-gnome-session -- --keep-settings`
  again and log in again, or the command fails with `unsupported operation` and says so.
- **KDE (KWin)** through its screenshot service, the `org.kde.KWin.ScreenShot2` interface that every KWin 6 has. The
  development version of KWin (the line after 6.8, not released yet) also has `org.kde.KWin.ScreenShot3`, which hands the
  image over in a memfd; the helper uses it when its `Version` is 1. KWin has to render to an image, which needs an OpenGL
  context up to and including 6.8: without it KWin cancels the screenshot, and the driver reports `unsupported operation`
  with that reason. Only the development version can also render without one, and there KWin does not report a failed copy of the image (the memfd stays empty), which comes out as a black picture. Up to KWin 6.7 KWin also lets only a
  program with a desktop file that lists `org.kde.KWin.ScreenShot2` in `X-KDE-DBUS-Restricted-Interfaces` use the
  service (`appium driver run linux configure-kde-session` writes that file for the helper), unless
  `KWIN_SCREENSHOT_NO_PERMISSION_CHECKS=1` is set in its environment (a session that is started for tests can); KWin 6.7.90 (a beta of 6.8) and later have
  no such restriction. The headless test containers have no OpenGL, so the tests skip there. In a KDE session of a
  VirtualBox VM (KWin 6.6.6) they pass, both on `llvmpipe` and on VirtualBox's accelerated `SVGA3D`.

## Window screenshots

`linux: windowScreenshot` takes the current window with its decorations (see [execute methods](../reference/execute-methods.md#linux-windowscreenshot)).
KWin takes the window itself, so a window that covers it is not in the picture and a part that is off the screen is
there. On GNOME the part of the screen that the window covers is taken, so what is above the window shows and a part
off the screen is left out. A minimized window cannot be taken.

Screenshots need the [native helper](../getting-started/index.md) in a version that has them (protocol 6). Screen
recording is not implemented.
