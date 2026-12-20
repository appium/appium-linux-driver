---
title: Getting Started
---

## Requirements

| Component | Minimum | Notes |
|--|--|--|
| Appium | 4.1.0 | |
| Node.js | 22.22.2, 24.15.0 or 26 | npm 10 or newer |
| Operating system | Linux, x64 or arm64 | Not macOS or Windows |
| glibc | 2.35 (2.39 for the streamer) | Needed by the prebuilt binaries only, see below. The helper runs on Ubuntu 22.04, Debian 12, Fedora and RHEL 10 or newer; the streamer on Ubuntu 24.04, Debian 13 or Fedora 40 or newer |
| Accessibility bus | `at-spi2-core` | Provides `org.a11y.Bus`; GNOME and KDE install it by default |
| Session | A user D-Bus session | `DBUS_SESSION_BUS_ADDRESS` must be set; `WAYLAND_DISPLAY` or `DISPLAY` for the apps' windows |

Appium has to run **inside the session that owns the applications**: it needs the session's
`DBUS_SESSION_BUS_ADDRESS` and, for Wayland apps, its `WAYLAND_DISPLAY`. A headless compositor works too, see
[Headless Sessions](../guides/headless-sessions.md).

The applications must publish an accessibility tree: GTK 3 and 4 do by default, Qt and Electron need the
settings from [Accessibility Setup](../guides/accessibility-setup.md).

### Native helper

Pointer and keyboard input and screen capture need the native helper, which is optional. The npm package ships
prebuilt binaries for `linux-x64` and `linux-arm64`, so no toolchain is needed on those. The binaries are built
on Ubuntu 22.04 and need **glibc 2.35 or newer**.

Pointer and keyboard input through the helper works with GNOME (Mutter 45 or newer) and with KDE's KWin (in a session
that permits the helper, such as the ones that [headless sessions](../guides/headless-sessions.md) describes). With
another compositor, or an older Mutter, the helper reports that input is unavailable.

If the prebuilt binary does not run on the host (older or musl-based distributions such as RHEL 9, Debian 11 and
Alpine, or another architecture), build the helper from source with `appium driver doctor linux`: it offers to
run the build, which needs Rust 1.89 or newer. Without a working binary only pointer and keyboard input and screen
capture are unavailable. You can also point `APPIUM_LINUX_HELPER` to your own binary.

The driver is tested on recent Ubuntu releases, on Ubuntu's development release and on AlmaLinux, which is the RHEL family;
see [Headless Sessions](../guides/headless-sessions.md#rhel-almalinux-rocky-and-fedora) for what SELinux changes.

### Streamer

The live [screen stream](../guides/screencast.md) is made with the streamer, `appium-linux-streamer`, which is also
optional and ships prebuilt for `linux-x64` and `linux-arm64`. It is separate from the helper because it loads
`libpipewire-0.3.so.0`, which a host may lack: the helper then still works, and the stream takes screenshots instead. The
prebuilt streamer needs glibc 2.39 or newer. Building it needs the development files of PipeWire (a version that
the Rust bindings support: not the 0.3.48 of Ubuntu 22.04) and libclang; see the guide.

Run `appium driver doctor linux` to check all of this.

## Installation

```bash
appium driver install --source=npm appium-linux-driver
appium driver doctor linux
```

To build the optional native helper from source instead of using the prebuilt one (needs Rust 1.89+), accept the
fix offered by `appium driver doctor linux`.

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
