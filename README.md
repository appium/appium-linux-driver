## Appium Linux Driver

<p align="center">
  <a href="https://appium.github.io/appium-linux-driver/">
    <picture>
      <source media="(prefers-color-scheme: light)" srcset="docs/assets/images/appium-plus-linux-light.png">
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/images/appium-plus-linux-dark.png">
      <img width="400" alt="Appium Linux Driver">
    </picture>
  </a>
</p>

<div align="center">

[![NPM version](http://img.shields.io/npm/v/@appium/linux-driver.svg)](https://npmjs.org/package/@appium/linux-driver)
[![Downloads](http://img.shields.io/npm/dm/@appium/linux-driver.svg)](https://npmjs.org/package/@appium/linux-driver)
[![Release](https://github.com/appium/appium-linux-driver/actions/workflows/publish.js.yml/badge.svg)](https://github.com/appium/appium-linux-driver/actions/workflows/publish.js.yml)

</div>

---

<p align="center"><b>
   <a href="https://appium.github.io/appium-linux-driver/">Documentation</a> |
   <a href="https://appium.github.io/appium-linux-driver/latest/getting-started/">Get Started</a> |
   <a href="https://github.com/appium/appium-linux-driver/blob/master/CHANGELOG.md">Changelog</a>
</b></p>

---

This is a black-box Appium driver for automating native and hybrid Linux desktop applications. It
reads and drives apps through [AT-SPI2](https://www.freedesktop.org/wiki/Accessibility/AT-SPI2/),
so it works with GTK, Qt and Electron apps on GNOME and KDE, on Wayland as well as X11.

```bash
appium driver install --source=npm @appium/linux-driver
appium driver doctor linux
```

```json
{
  "platformName": "linux",
  "appium:automationName": "Linux",
  "appium:appPath": "gnome-calculator"
}
```

## Documentation

You can access the documentation here: [**https://appium.github.io/appium-linux-driver**](https://appium.github.io/appium-linux-driver)

## Acknowledgements

The screen capture binaries of this driver encode JPEG with [jpeg-encoder](https://github.com/vstroebel/jpeg-encoder):
this software is based in part on the work of the Independent JPEG Group.
