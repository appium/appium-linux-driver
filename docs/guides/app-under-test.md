---
title: Application Under Test
---

The driver automates one application at a time: the application under test (AUT). Element lookups, the page source,
windows and screenshots of an element all work on it.

## Choosing the application

The AUT is the app that the session starts with:

- [`appium:appPath`](../reference/capabilities.md#application) launches an executable.
- [`appium:processId`](../reference/capabilities.md#application) attaches to a running process.
- With neither, the session has no AUT, and the commands that need one fail with a message that says so until
  [`linux: launchApp`](../reference/execute-methods.md#linux-launchapp) starts an app.

It can change during the session:

- [`linux: launchApp`](../reference/execute-methods.md#linux-launchapp) starts an app, or activates it if it is running,
  and makes it the AUT.
- [`linux: activateApp`](../reference/execute-methods.md#linux-activateapp) makes a running app the AUT and brings it to
  the front, or starts it.
- [`linux: terminateApp`](../reference/execute-methods.md#linux-terminateapp) terminates an app. If it is the AUT, there
  is none afterwards.

[`linux: queryAppState`](../reference/execute-methods.md#linux-queryappstate) and
[`linux: listApplications`](../reference/execute-methods.md#linux-listapplications) only report. These commands
return window handles, so a test can start an app, pick a window with `switchToWindow`, and later ask which windows a
quit left behind.

When the AUT changes, the elements that were found are forgotten (they fail with `no such element`) and the window that
`switchToWindow` selected is no longer selected. The previous app keeps running. Launching or activating the app that
already is the AUT changes nothing of that.

## Finding a running app

An app is found by what its process runs: the executable itself, or the script that an interpreter runs (`python3 app.py`
is the program `app.py`). A name without a slash is resolved through `PATH` first, so `gnome-calculator` and
`/usr/bin/gnome-calculator` are the same app. A script counts only if it starts with `#!` and is the first argument of the
interpreter that does not start with `-`, so `python3 -u app.py` counts and `python3 -X utf8 app.py` does not.

A launcher that starts another program (`firefox` as a shell script that starts `firefox-bin`) is found only if the
driver launched it; for other apps, use `processId`.

[`appium:noReset`](../reference/capabilities.md#application) uses this at the start of the session: a running app is
attached to instead of starting another one. An app that hands over to a running instance of itself (many GTK apps do)
works the same way with `linux: launchApp`.

## When the app ends

The apps that the driver launched, including those of `linux: launchApp`, are terminated with their whole process group
when the session ends (SIGTERM, then SIGKILL after 3 seconds), unless [`appium:skipAppKill`](../reference/capabilities.md#application) is set. An app that was
attached (`processId` or `noReset`) is left running.

If the AUT exits during the session, the next command that needs it fails with a message that says that the app has
exited, probably because it crashed. The driver does not look for it again; start it with `linux: launchApp`.
