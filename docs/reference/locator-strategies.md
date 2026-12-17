---
title: Locator Strategies
---

All strategies are evaluated against the XML form of the accessibility tree (see
[Element Attributes](./element-attributes.md)). Every lookup reads a fresh snapshot of the tree, and honours
the implicit wait timeout.

| Strategy | Matches | Example |
|--|--|--|
| `id` | `accessibility-id` attribute | `calc_7_button` |
| `accessibility id` | `accessibility-id` attribute, else the accessible name | `calc_7_button`, `Seven` |
| `name` | accessible name | `7` |
| `class name` | role name | `button`, `text`, `frame` |
| `xpath` | any XPath 2.0+ expression (XPath 3.1 is supported) | `//button[@name="7"][@showing="true"]` |

!!! info "Role names"

    Role names are derived from the numeric AT-SPI role, so a button is `button` in GTK and Qt alike
    (Qt sends `push button` itself). The `class name` locator also accepts the legacy `push button` spelling.
    In XPath, roles with spaces use underscores: `//toggle_button`.

!!! warning "Accessible ids differ by toolkit"

    GTK 4 reports the widget's buildable id (`calc_7_button`). Qt reports the object-name path
    (`QApplication.MainWindow#1.KCalculator.pb7`). Names are often more portable, and Qt names may be
    spelled out (`Seven`).
