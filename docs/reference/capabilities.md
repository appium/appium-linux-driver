---
title: Capabilities
---

This page lists the capabilities implemented by the Linux driver. To learn more about capabilities, refer to
the [Appium documentation](https://appium.io/docs/en/latest/guides/caps/).

## Standard

### platformName

| Name | Type | Default |
| -- | -- | -- |
| `platformName` | `string` | Not specified |

Must be set to `linux` (case-insensitive).

## General

### automationName

| Name | Type | Default |
| -- | -- | -- |
| `appium:automationName` | `string` | Not specified |

Must be set to `Linux`.

## Application

Exactly one of `appium:appPath` and `appium:processId` is required.

| Name | Type | Default | Description |
| -- | -- | -- | -- |
| `appium:appPath` | `string` | Not specified | Executable to launch: an absolute path, or a name resolved through `PATH`. |
| `appium:arguments` | `string[]` | `[]` | Command line arguments of the launched app. Electron apps need `--force-renderer-accessibility`. |
| `appium:environment` | `object` | `{}` | Extra environment variables of the launched app. Accessibility variables (`GTK_A11Y`, `QT_ACCESSIBILITY`, ...) are set by the driver. |
| `appium:processId` | `number` | Not specified | Attach to a running process (or one of its child processes) instead of launching one. |
| `appium:launchTimeout` | `number` | `20000` | Milliseconds to wait for the app to appear on the accessibility bus and for its tree to settle. |
| `appium:clickSettleDelay` | `number` | `0` | Milliseconds to wait after a click. AT-SPI actions run asynchronously in the app, so the UI can lag behind (about 250 ms was measured for GNOME Calculator). Prefer explicit waits; use this to slow every click uniformly. |
| `appium:searchAllWindows` | `boolean` | `false` | Keep searching all windows after `switchToWindow`. By default lookups and the page source are limited to the current window, plus its menus and popovers. |
| `appium:skipAppKill` | `boolean` | `false` | Leave the launched app running when the session ends. |

## Server Arguments

Server arguments configure the Appium server, so they are not under the control of a client.

| Argument | Type | Default | Description |
| -- | -- | -- | -- |
| `--driver-linux-helper-path` | `string` | Not specified | Path to an `appium-linux-helper` binary to use instead of the one that ships with the driver. Otherwise `$APPIUM_LINUX_HELPER`, the release build of this package (made when the prebuilt binary does not run on the host), then the prebuilt binary of the host (`prebuilds/<platform>-<arch>`). The driver starts the helper when a command needs it and stops it with the session. |
