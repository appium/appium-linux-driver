---
title: Hybrid Applications
---

The driver automates the Chromium-based web views of apps such as Electron, Chrome or CEF apps. That makes it
possible to read the page source of a web view, and to find and use the elements in it.

!!! warning

    Web views of other engines, such as WebKitGTK, are not supported. Their content is only available through the
    accessibility tree of the app, which the native context shows.

## Enabling web views

Web views are not available by default. Set [`appium:webviewEnabled`](../reference/capabilities.md#web-context) to
`true`.

Each web view is reached through the debugging port of the app. The driver chooses a port and starts the apps that it
launches (with `appium:appPath` or [`linux: launchApp`](../reference/execute-methods.md#linux-launchapp)) with
`--remote-debugging-port=<port>`. The port is the same for the whole session, so only one app at a time can offer
web views.

!!! warning

    The debugging port has no authentication: every local user can read the pages of the app and drive them through
    it. It listens on `127.0.0.1` only. Use web views on hosts that you trust, such as a test machine.

An app that is already running (`appium:noReset` or `appium:processId`) may not have the flag, so the port is given
with [`appium:webviewDevtoolsPort`](../reference/capabilities.md#web-context), and the app must have been started with it. The
session fails without it.

Chrome 136 and later ignores `--remote-debugging-port` when it runs with its default user data directory, so a Chrome
that the driver starts needs a directory of its own, such as a fresh one from `mktemp -d`, in `appium:arguments`
(`--user-data-dir=<directory>`). Without it, the web views are not listed. That also lets a second instance start next
to a running one. Electron and CEF apps are not affected. Electron apps need `--force-renderer-accessibility` for the
native tree.

## Contexts

The web views are separate contexts of the [context API](https://appium.io/docs/en/latest/guides/context/). A session
starts in the native context, `NATIVE_APP`, which is the accessibility tree of the
[application under test](app-under-test.md). Each page of the app is a context `WEBVIEW_<id>`. To use one, switch to
it with `driver.switch_to.context(...)`. [`linux: getContexts`](../reference/execute-methods.md#linux-getcontexts)
lists the web views with their titles and URLs.

In a web view context, the commands go to a Chromedriver that is attached to the page, except:

* The `linux:` execute methods are handled by the driver, and any other script runs in the page.
* The commands for contexts and timeouts are handled by the driver, and the timeouts are kept across contexts.

So the web view gives the DOM page source, the W3C locator strategies (CSS and XPath over the DOM), and no
driver-specific ones such as `-linux predicate string`.

The native context is back with `NATIVE_APP`, which stops the Chromedriver, and also when the application under test
changes, is terminated or exits (the driver notices that at the next command), or when the Chromedriver exits. A switch
to another web view replaces the Chromedriver once the new one runs, so a switch that fails leaves the current context
as it was; a switch to the web view that is selected does nothing.

## BiDi

The driver can hand the [BiDi](https://w3c.github.io/webdriver-bidi/) connection of the session over to the Chromedriver
of the selected web view, so that a client gets the commands and the events of the page, such as `log.entryAdded`,
`browsingContext.load` or `network.responseCompleted`. It takes two capabilities, as Chromedriver opens a BiDi socket
only if it is asked to:

* `webSocketUrl: true`, to ask for BiDi at all;
* [`appium:chromedriverForwardBiDi`](../reference/capabilities.md#web-context): `true`.

Appium connects the upstream socket when the client opens its BiDi connection, to the Chromedriver that runs at that
moment. So **open the connection after switching to the web view**. A connection that was opened before stays with the
driver, which handles the events of Appium itself only, and so does one opened in the native context or after the
switch back to it. A switch to another page of the same app keeps the Chromedriver, and with it the connection. A
connection that is forwarded closes when its Chromedriver exits, such as at the switch back to `NATIVE_APP`.

The events of the driver itself, such as those of the [screen stream](screencast.md), reach the client on a forwarded
connection too.

## Managing Chromedriver

The version of Chromedriver has to follow the version of Chromium in the web view, and a mismatch makes it fail to
attach (the major versions must almost always match). There are two ways to get a matching one.

### Automatic download

The driver can download the version that fits the web view when the context is switched. As this lets clients make
the Appium server host download files, it needs the [`chromedriver_autodownload`](../reference/insecure-features.md)
feature:

```sh
appium server --allow-insecure linux:chromedriver_autodownload
```

The downloaded executables are stored in the directory of
[`appium:chromedriverExecutableDir`](../reference/capabilities.md#web-context).

### Capabilities

An executable that is already on the host is given with
[`appium:chromedriverExecutable`](../reference/capabilities.md#web-context). A directory with several of them, from which the
one that fits is used, is given with `appium:chromedriverExecutableDir`.

Only the official builds of Chromedriver, which `appium-chromedriver` knows by their checksums, are run. A custom or patched
build is rejected, unless the server enables the
[`chromedriver_allow_any_executable`](../reference/insecure-features.md#chromedriver_allow_any_executable) feature:

```sh
appium server --allow-insecure linux:chromedriver_allow_any_executable
```

See the [version selection](https://developer.chrome.com/docs/chromedriver/downloads/version-selection) guide of
Chromedriver for getting the right one by hand.

## Troubleshooting

The web view that is not listed is one that the app does not expose: it was not started with the port that the
session expects. The debugging endpoint is on `127.0.0.1`; `http://127.0.0.1:<port>/json/list` shows the pages.

To change the download CDN of Chromedriver, see the
[README of appium-chromedriver](https://github.com/appium/appium-android/tree/main/packages/chromedriver#custom-binaries-url).
