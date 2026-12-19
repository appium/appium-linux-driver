//! Bindings of KWin's `kde_output_order_v1`, generated from `protocols/kde-output-order-v1.xml`: the outputs by
//! priority, of which the first is the primary one. Plasma calls it an implementation detail of the desktop, so a
//! compositor that changes it only costs the answer which monitor is primary.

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
    wayland_scanner::generate_interfaces!("protocols/kde-output-order-v1.xml");
}
use self::__interfaces::*;

wayland_scanner::generate_client_code!("protocols/kde-output-order-v1.xml");
