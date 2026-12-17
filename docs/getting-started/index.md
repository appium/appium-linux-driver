---
title: Getting Started
---

## Requirements

- A Linux machine with a desktop session, or a headless compositor (see
  [Headless Sessions](../guides/headless-sessions.md)).
- `at-spi2-core` (provides the accessibility bus). Run `appium driver doctor linux` to check.
- Appium 3 or newer, and Node.js as required by Appium.

Appium has to run **inside the session that owns the applications**: it needs the session's
`DBUS_SESSION_BUS_ADDRESS` and, for Wayland apps, its `WAYLAND_DISPLAY`.

## Installation

```bash
appium driver install --source=npm appium-linux-driver
appium driver doctor linux
```

To build the optional native helper (needs a Rust toolchain):

```bash
cd "$(appium driver list --installed --json | jq -r '.linux.installPath')" && npm run build:helper
```

## Your First Session

```python
from appium import webdriver
from appium.options.common import AppiumOptions

options = AppiumOptions()
options.load_capabilities({
    'platformName': 'linux',
    'appium:automationName': 'Linux',
    'appium:appPath': 'gnome-calculator',
})
driver = webdriver.Remote('http://127.0.0.1:4723', options=options)
driver.find_element('accessibility id', 'calc_7_button').click()
print(driver.page_source)
driver.quit()
```

To see which names and ids an application exposes, read the page source, or inspect it with a tool such as
[Accerciser](https://wiki.gnome.org/Apps/Accerciser).
