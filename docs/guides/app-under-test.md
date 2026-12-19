---
title: Application Under Test
---

The driver automates one application at a time: the application under test (AUT). Element lookups, the page source,
windows and screenshots of an element all work on it.

## Choosing the application

The AUT is the app that the session starts with:

- [`appium:appPath`](../reference/capabilities.md#application) launches an executable.
- [`appium:processId`](../reference/capabilities.md#application) attaches to a running process.
- With neither, the session has no AUT. The commands that need one fail with a message that says so, until
  [`linux: launchApp`](../reference/execute-methods.md#linux-launchapp) starts an app.

The AUT can change during the session:

* [`linux: launchApp`](../reference/execute-methods.md#linux-launchapp) starts an app, or activates it if it is
  running, and makes it the AUT.
* [`linux: activateApp`](../reference/execute-methods.md#linux-activateapp) makes a running app the AUT and brings it to
  the front, or starts it.
* [`linux: terminateApp`](../reference/execute-methods.md#linux-terminateapp) terminates an app. If it is the AUT, there
  is none afterwards.

[`linux: queryAppState`](../reference/execute-methods.md#linux-queryappstate) tells whether an app runs and has the
focus, and [`linux: listApplications`](../reference/execute-methods.md#linux-listapplications) lists everything on the
accessibility bus. Neither changes the AUT.

The commands report the windows of the app, as the handles of `getWindowHandles`: `launchApp` and `activateApp`
return the handles of the windows of the app, `terminateApp` those that went away with it, and `queryAppState` lists
them with their states. So a test can start an app, pick a window with `switchToWindow`, and later ask which windows
a quit left behind.

When the AUT changes, the elements that were found are forgotten (they fail with `no such element`) and the
window that `switchToWindow` selected is no longer selected. The app that was the AUT before keeps running.

## Finding a running app

An app that is running is found by what its process runs: the executable itself, or the script that an interpreter
runs (`python3 app.py` is the program `app.py`). A script counts only if it starts with `#!`, the process runs the interpreter that this line names (`env` is looked through),
and the script is the first argument of the process that does not start with `-`, so `python3 -u app.py` counts and
`python3 -X utf8 app.py` does not (`utf8` is taken for the script). A relative path is read from the directory that the
process runs in. A name without a slash is resolved through `PATH` first, so
`gnome-calculator` and `/usr/bin/gnome-calculator` are the same app. A launcher that starts another program
(`firefox` as a shell script that starts `firefox-bin`) is found only if the driver launched it. For the other apps,
use `processId`.

[`appium:noReset`](../reference/capabilities.md#application) uses this at the start of the session: if the app is
running, the session attaches to it instead of starting another one. An app that the session did not start is not
terminated when it ends.

## When the app ends

The apps that the driver launched are terminated when the session ends, with their whole process group, unless
[`appium:skipAppKill`](../reference/capabilities.md#application) is set. That includes the apps that
`linux: launchApp` started, not only the first one. An app that was started by someone else (attached by
`processId` or by `noReset`) is left running.

If the AUT exits during the session, the next command that needs it fails with a message that says that the app has
exited, probably because it crashed, and the driver does not try to find it again. Start it with `linux: launchApp`.

An app that hands over to a running instance of itself when it starts (many GTK apps do) works with this: while it runs,
`linux: launchApp` activates the running instance instead of starting another one.
