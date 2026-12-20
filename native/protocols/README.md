# Vendored Wayland protocols

`fake-input.xml` is `org_kde_kwin_fake_input` version 6 from
[plasma-wayland-protocols](https://invent.kde.org/libraries/plasma-wayland-protocols) tag v1.19.0 (`src/protocols/fake-input.xml`),
copyright 2015 Martin Gräßlin, LGPL-2.1-or-later (SPDX header in the file). `helper/src/input/fake_input.rs` generates the
client bindings from it at build time with `wayland-scanner`. The `wayland-protocols-plasma` crate has version 5 only,
which lacks `keyboard_keysym`; drop the file once a release of the crate has version 6.
