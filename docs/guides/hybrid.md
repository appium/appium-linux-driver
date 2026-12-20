---
title: Hybrid Applications
---

The driver automates the Chromium-based web views of apps such as Electron, Chrome or CEF apps: read the page source of
a web view, and find and use the elements in it.

!!! warning

    Web views of other engines, such as WebKitGTK, and of Microsoft Edge are not supported. Their content is only available through the
    accessibility tree of the app, which the native context shows.

## Enabling web views

Set [`appium:webviewEnabled`](../reference/capabilities.md#web-context) to `true`. The driver chooses a debugging port and
starts the apps that it launches (with `appium:appPath` or [`linux: launchApp`](../reference/execute-methods.md#linux-launchapp))
with `--remote-debugging-port=<port>`. The port is the same for the whole session, so only one app at a time can offer
web views.

An app that is already running (`appium:noReset` or `appium:processId`) may lack the flag, so give the port with
[`appium:webviewDevtoolsPort`](../reference/capabilities.md#web-context) and start the app with it. The session fails
without it.

!!! warning

    The debugging port has no authentication: every local user can read the pages of the app and drive them through
    it. It listens on `127.0.0.1` only. Use web views on hosts that you trust, such as a test machine.

Chrome 136 and later ignores `--remote-debugging-port` with its default user data directory, so a Chrome that the driver
starts needs `--user-data-dir=<directory>` of its own (such as one from `mktemp -d`) in `appium:arguments`. Electron and
CEF apps are not affected. Electron apps need `--force-renderer-accessibility` for the native tree.

## Contexts

A session starts in the native context, `NATIVE_APP`, which is the accessibility tree of the
[application under test](app-under-test.md). Each page of the app is a context `WEBVIEW_<id>`, which you reach with
`driver.switch_to.context(...)`; [`linux: getContexts`](../reference/execute-methods.md#linux-getcontexts) lists them with
titles and URLs.

In a web view context, the commands go to a Chromedriver that is attached to the page, so you get the DOM page source and
the W3C locator strategies (CSS and XPath over the DOM), but not driver-specific ones such as `-linux predicate string`.
Exceptions: the `linux:` execute methods and the commands for contexts and timeouts are handled by the driver.

The native context is back with `NATIVE_APP`, when the application under test changes, is terminated or exits, or when
the Chromedriver exits. A switch to another page of the app reuses the running Chromedriver where it can. Otherwise a new Chromedriver
replaces it once it runs, so a switch that fails leaves the current context as it was. Extension pages are not listed.

## BiDi

The driver can hand the [BiDi](https://w3c.github.io/webdriver-bidi/) connection of the session over to the Chromedriver
of the selected web view, so that a client gets the events of the page, such as `log.entryAdded` or
`network.responseCompleted`. It needs `webSocketUrl: true` and
[`appium:chromedriverForwardBiDi`](../reference/capabilities.md#web-context) `true`.

**Open the BiDi connection after switching to the web view.** A connection that was opened earlier, or in the native
context, stays with the driver and handles the events of Appium only. A forwarded connection survives a switch to another
page of the same app, and closes when its Chromedriver exits, such as at the switch back to `NATIVE_APP`. The events of
the driver, such as the [screen stream](screencast.md), reach a forwarded connection too.

## Managing Chromedriver

The version of Chromedriver has to match the Chromium of the web view (the major versions almost always). There are two
ways to get one:

- **Automatic download** when the context is switched. It lets clients make the server host download files, so it needs
  the [`chromedriver_autodownload`](../reference/insecure-features.md#chromedriver_autodownload) feature
  (`appium server --allow-insecure linux:chromedriver_autodownload`). Downloads go to
  [`appium:chromedriverExecutableDir`](../reference/capabilities.md#web-context).
- **A Chromedriver on the host**, given with `appium:chromedriverExecutable`, or a directory of several with
  `appium:chromedriverExecutableDir`, from which the matching one is used. Only official builds, known by their
  checksums, are run, unless the server enables
  [`chromedriver_allow_any_executable`](../reference/insecure-features.md#chromedriver_allow_any_executable).

See the [version selection](https://developer.chrome.com/docs/chromedriver/downloads/version-selection) guide of
Chromedriver to get the right build by hand, and the
[README of appium-chromedriver](https://github.com/appium/appium-android/tree/main/packages/chromedriver#custom-binaries-url)
to change the download CDN.

## Troubleshooting

A web view that is not listed is one that the app does not expose: it was not started with the port that the session
expects. `http://127.0.0.1:<port>/json/list` shows the pages.
