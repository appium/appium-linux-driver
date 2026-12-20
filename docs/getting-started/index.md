---
title: Getting Started
---

## Requirements

| Component | Minimum |
|--|--|
| Appium | 4.1.0 |
| Node.js | 22.22.2, 24.15.0 or 26 (npm 10 or newer) |
| Operating system | Linux, x64 or arm64 |
| Accessibility bus | `at-spi2-core`, which GNOME and KDE install by default |
| Session | A user D-Bus session (`DBUS_SESSION_BUS_ADDRESS`), and `WAYLAND_DISPLAY` or `DISPLAY` for the windows of the apps |

Appium has to run **inside the session that owns the applications**. A headless compositor works too, see
[Headless Sessions](../guides/headless-sessions.md). The applications must publish an accessibility tree: GTK does by
default, Qt and Electron need the settings from [Accessibility Setup](../guides/accessibility-setup.md).

### Native helper

Input, window geometry, screenshots and the clipboard need the native helper, which is optional. The npm package ships
it prebuilt for `linux-x64` and `linux-arm64`; the binary needs glibc 2.35 or newer (Ubuntu 22.04, Debian 12, Fedora,
RHEL 10). It works with GNOME (Mutter 45 or newer) and KDE (KWin 6); another compositor reports that the feature is
unavailable. [Compositor Setup](../guides/compositor-setup.md) tells what each one needs.

If the binary does not run on the host (RHEL 9, Debian 11, Alpine, another architecture), `appium driver doctor linux`
offers to build it from source, which needs Rust 1.89 or newer. `APPIUM_LINUX_HELPER` points to a binary of your own.

### Streamer

The [screen stream](../guides/screencast.md) uses a second optional program, `appium-linux-streamer`, shipped prebuilt
for the same platforms. It needs glibc 2.39 or newer and `libpipewire-0.3.so.0`. Without it the stream takes screenshots
instead. [H.264 video](../guides/screencast.md#video) also needs the [OpenH264 library](../guides/screencast.md#openh264)
of the host, and its [audio track](../guides/screencast.md#audio) FDK AAC.

`appium driver doctor linux` checks all of this.

## Installation

```bash
appium driver install --source=npm @appium/linux-driver
appium driver doctor linux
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
