---
title: Insecure Features
---

Some [insecure driver features](https://appium.io/docs/en/latest/guides/security/) are disabled by
default. They can be enabled upon launching Appium as follows:
```
appium --allow-insecure linux:<feature-name>
```
or
```
appium --relaxed-security
```

For other insecure feature names recognized by the Appium server, see
[their Appium docs reference page](https://appium.io/docs/en/latest/reference/cli/insecure-features/).

## `chromedriver_autodownload`

Enables automatic download of a Chromedriver binary compatible with the active web view, as the client can make
the Appium server host download files this way. Only relevant in a web view context.

Refer to [the Hybrid Applications guide](../guides/hybrid.md#managing-chromedriver) for more details.

## `chromedriver_allow_any_executable`

Allows the web views to be driven by a Chromedriver that is not a known build. By default, an executable (from
[`appium:chromedriverExecutable`](capabilities.md#web-context) or the
[`appium:chromedriverExecutableDir`](capabilities.md#web-context) directory) is run only if its SHA-256 checksum is on the
list of the official Chromedriver and Microsoft Edge WebDriver builds that ships with `appium-chromedriver`; anything
else fails when the context is switched. With the feature, any executable is run, so a client that sets the capability
can run a program of its choice on the Appium server host.

Refer to [the Hybrid Applications guide](../guides/hybrid.md#managing-chromedriver) for more details.
