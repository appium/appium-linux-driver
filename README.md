# Appium Linux Driver

[![npm](https://img.shields.io/npm/v/appium-linux-driver.svg)](https://www.npmjs.com/package/appium-linux-driver)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

> **Early development.** Element lookup, page source, element state and AT-SPI actions work. Pointer and
> keyboard input, screenshots and web contexts are not implemented yet.

An [Appium](https://appium.io) driver for black-box testing of Linux desktop applications. It reads and drives
apps through [AT-SPI2](https://www.freedesktop.org/wiki/Accessibility/AT-SPI2/), so it works with GTK, Qt and
Electron apps on GNOME and KDE, on Wayland as well as X11.

```bash
appium driver install --source=npm appium-linux-driver
appium driver doctor linux
```

```json
{
  "platformName": "linux",
  "appium:automationName": "Linux",
  "appium:appPath": "gnome-calculator"
}
```

Documentation: <https://appium.github.io/appium-linux-driver>. See `docs/overview.md` for how it works and what is
supported.

## Development

```bash
npm install && npm run build && npm test
```

Functional tests run in a headless GNOME session inside a container, which also works on macOS:

```bash
export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock   # Colima
docker/run-in-docker.sh 'npm install && dbus-run-session -- .github/scripts/headless-gnome.sh .github/scripts/run-e2e.sh'
```

## License

Apache-2.0
