---
hide:
  - navigation
  - toc

title: Welcome
---
<style>
  .md-typeset h1 {
    display: none;
  }
</style>

Welcome to the Appium Linux Driver documentation! The Linux driver is a black-box test automation
framework for Linux desktop applications. It reads and drives apps through
[AT-SPI2](https://www.freedesktop.org/wiki/Accessibility/AT-SPI2/), the accessibility stack that GNOME,
KDE and most toolkits implement, and works on Wayland as well as X11.

The Linux driver is part of the Appium test automation tool. For information on Appium itself,
please visit [the Appium documentation](https://appium.io).

!!! warning "Early development"

    The driver is being built. Element lookup, page source, element attributes and AT-SPI actions
    work. Pointer and keyboard input, screenshots and screen recording need the native helper, which is
    not implemented yet. See the [Overview](./overview.md#status).

## Explore the Documentation

<div class="grid cards" markdown>

-   Check out the [__Overview__](./overview.md) to learn how the driver works
-   Go through the [__Getting Started__](./getting-started/index.md) steps to get set up
-   Browse the [__Reference__](./reference/capabilities.md) for capabilities and locators
-   Learn how to run [__headless sessions__](./guides/headless-sessions.md) in CI

</div>
