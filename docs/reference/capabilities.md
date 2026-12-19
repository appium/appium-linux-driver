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

The [application under test](../guides/app-under-test.md) is the one that `appium:appPath` or `appium:processId` names.
Give at most one of them; without both, the session starts without an application and
[`linux: launchApp`](execute-methods.md#linux-launchapp) starts one later.

| Name | Type | Default | Description |
| -- | -- | -- | -- |
| `appium:appPath` | `string` | Not specified | Executable to launch: an absolute path, or a name resolved through `PATH`. |
| `appium:processId` | `number` | Not specified | Attach to a running process (or one of its child processes) instead of launching one. |
| `appium:arguments` | `string[]` | `[]` | Command line arguments of the launched app. Electron apps need `--force-renderer-accessibility`. Does not apply with `appium:noReset` if the app is already running. |
| `appium:environment` | `object` | `{}` | Extra environment variables of the launched app. Accessibility variables (`GTK_A11Y`, `QT_ACCESSIBILITY`, ...) are set by the driver. Does not apply with `appium:noReset` if the app is already running. |
| `appium:noReset` | `boolean` | `false` | Use a running instance of `appium:appPath` instead of launching another one; the app is launched if none is running. The match is by the executable of the process, so a launcher script that starts another program is not found. An app that was already running is left running when the session ends. |
| `appium:launchTimeout` | `number` | `20000` | Milliseconds to wait for the app to appear on the accessibility bus and for its tree to settle. |
| `appium:clickSettleDelay` | `number` | `0` | Milliseconds to wait after a click. AT-SPI actions run asynchronously in the app, so the UI can lag behind (about 250 ms was measured for GNOME Calculator). Prefer explicit waits; use this to slow every click uniformly. |
| `appium:searchAllWindows` | `boolean` | `false` | Keep searching all windows after `switchToWindow`. By default lookups and the page source are limited to the current window, plus its menus and popovers. |
| `appium:skipAppKill` | `boolean` | `false` | Leave the apps that the driver launched running when the session ends. |
