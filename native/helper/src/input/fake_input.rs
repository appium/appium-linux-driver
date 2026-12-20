//! Bindings of KWin's `org_kde_kwin_fake_input` version 6, generated from `native/protocols/fake-input.xml`. The
//! `wayland-protocols-plasma` crate has version 5, which lacks `keyboard_keysym`.

#![allow(
    dead_code,
    non_camel_case_types,
    non_snake_case,
    non_upper_case_globals,
    unused_imports,
    unused_variables,
    unused_unsafe,
    clippy::all
)]

use wayland_client;
use wayland_client::protocol::*;

pub mod __interfaces {
    use wayland_client::backend as wayland_backend;
    wayland_scanner::generate_interfaces!("../protocols/fake-input.xml");
}
use self::__interfaces::*;

wayland_scanner::generate_client_code!("../protocols/fake-input.xml");
