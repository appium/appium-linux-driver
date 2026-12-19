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
