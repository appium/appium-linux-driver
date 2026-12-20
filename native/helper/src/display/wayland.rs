//! Reads the monitors from the Wayland display of the session: `wl_output` gives the mode and the connector, and
//! `xdg_output` the logical position and size, which is what the rest of the helper counts in.

use std::time::Duration;

use wayland_client::globals::{registry_queue_init, GlobalListContents};
use wayland_client::protocol::wl_callback::{self, WlCallback};
use wayland_client::protocol::wl_output::{self, Mode, Transform, WlOutput};
use wayland_client::protocol::wl_registry::{self, WlRegistry};
use wayland_client::{Connection, Dispatch, Proxy, QueueHandle, WEnum};
use wayland_protocols::xdg::xdg_output::zv1::client::zxdg_output_manager_v1::ZxdgOutputManagerV1;
use wayland_protocols::xdg::xdg_output::zv1::client::zxdg_output_v1::{self, ZxdgOutputV1};
use wayland_protocols_plasma::output_order::v1::client::kde_output_order_v1::{
    self, KdeOutputOrderV1,
};

use super::{describe, mutter, Display, DisplayError, Raw};
use crate::compositor::{roundtrip, Synced};

/// How long the compositor may take to answer; a hung one is reported
const ROUNDTRIP_TIMEOUT: Duration = Duration::from_secs(5);
/// The version of `wl_output` that has the name and the description
const OUTPUT_VERSION: u32 = 4;

#[derive(Default)]
struct State {
    outputs: Vec<Raw>,
    /// The names of the outputs by priority (KWin), up to the first `done`
    order: Vec<String>,
    order_done: bool,
    /// Set when the compositor has answered the last `wl_display.sync`
    synced: bool,
}

/// Connects to the Wayland display of the session and reads the monitors
pub fn list() -> Result<Vec<Display>, DisplayError> {
    let connection = Connection::connect_to_env()
        .map_err(|e| DisplayError::Unavailable(format!("no Wayland display to connect to: {e}")))?;
    let (globals, mut queue) = registry_queue_init::<State>(&connection)
        .map_err(|e| DisplayError::Failed(format!("cannot read the Wayland globals: {e}")))?;
    let qh = queue.handle();
    let manager: Option<ZxdgOutputManagerV1> = globals.bind(&qh, 1..=3, ()).ok();
    // KWin tells which output is the primary one; other compositors have no such protocol
    let order: Option<KdeOutputOrderV1> = globals.bind(&qh, 1..=1, ()).ok();
    let mut state = State::default();
    // The proxies stay alive until the events are in
    let mut proxies = Vec::new();
    for global in globals
        .contents()
        .clone_list()
        .into_iter()
        .filter(|g| g.interface == "wl_output")
    {
        let index = state.outputs.len();
        state.outputs.push(Raw {
            global: global.name,
            integer_scale: 1,
            ..Raw::default()
        });
        let output: WlOutput =
            globals
                .registry()
                .bind(global.name, global.version.min(OUTPUT_VERSION), &qh, index);
        let xdg = manager
            .as_ref()
            .map(|m| m.get_xdg_output(&output, &qh, index));
        proxies.push((output, xdg));
    }
    // The first round trip delivers the events of the objects bound above, the second those that they trigger
    for _ in 0..2 {
        roundtrip(&connection, &mut queue, &mut state, ROUNDTRIP_TIMEOUT)
            .map_err(DisplayError::Failed)?;
    }
    for (output, xdg) in proxies {
        if let Some(xdg) = xdg {
            xdg.destroy();
        }
        if output.version() >= 3 {
            output.release();
        }
    }
    if let Some(order) = &order {
        order.destroy();
    }
    // Mutter says it on the bus, and only Mutter offers gtk_shell1, so no other compositor pays for the question
    let is_mutter = globals
        .contents()
        .with_list(|list| list.iter().any(|g| g.interface == "gtk_shell1"));
    let primary = match (&order, is_mutter) {
        (Some(_), _) => state.order.first().cloned(),
        (None, true) => mutter::primary_connector(),
        (None, false) => None,
    };
    let displays = describe(&state.outputs, primary.as_deref());
    if displays.is_empty() {
        return Err(DisplayError::Failed(
            "the compositor reports no monitor with a size".into(),
        ));
    }
    Ok(displays)
}

impl Synced for State {
    fn set_synced(&mut self, synced: bool) {
        self.synced = synced;
    }
    fn is_synced(&self) -> bool {
        self.synced
    }
}

impl Dispatch<WlRegistry, GlobalListContents> for State {
    fn event(
        _: &mut Self,
        _: &WlRegistry,
        _: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<WlCallback, ()> for State {
    fn event(
        state: &mut Self,
        _: &WlCallback,
        event: wl_callback::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wl_callback::Event::Done { .. } = event {
            state.synced = true;
        }
    }
}

impl Dispatch<ZxdgOutputManagerV1, ()> for State {
    fn event(
        _: &mut Self,
        _: &ZxdgOutputManagerV1,
        _: <ZxdgOutputManagerV1 as wayland_client::Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<KdeOutputOrderV1, ()> for State {
    fn event(
        state: &mut Self,
        _: &KdeOutputOrderV1,
        event: kde_output_order_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            // A later list replaces the first, and only the first is read
            kde_output_order_v1::Event::Output { output_name } if !state.order_done => {
                state.order.push(output_name)
            }
            kde_output_order_v1::Event::Done => state.order_done = true,
            _ => {}
        }
    }
}

impl Dispatch<WlOutput, usize> for State {
    fn event(
        state: &mut Self,
        _: &WlOutput,
        event: wl_output::Event,
        index: &usize,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let Some(raw) = state.outputs.get_mut(*index) else {
            return;
        };
        match event {
            wl_output::Event::Geometry {
                x, y, transform, ..
            } => {
                raw.geometry_position = Some((x, y));
                raw.turned = matches!(
                    transform,
                    WEnum::Value(
                        Transform::_90
                            | Transform::_270
                            | Transform::Flipped90
                            | Transform::Flipped270
                    )
                );
            }
            wl_output::Event::Mode {
                flags: WEnum::Value(flags),
                width,
                height,
                ..
            } if flags.contains(Mode::Current) => raw.mode = Some((width, height)),
            wl_output::Event::Scale { factor } => raw.integer_scale = factor,
            wl_output::Event::Name { name } => raw.name = Some(name),
            wl_output::Event::Description { description } => raw.description = Some(description),
            _ => {}
        }
    }
}

impl Dispatch<ZxdgOutputV1, usize> for State {
    fn event(
        state: &mut Self,
        _: &ZxdgOutputV1,
        event: zxdg_output_v1::Event,
        index: &usize,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let Some(raw) = state.outputs.get_mut(*index) else {
            return;
        };
        match event {
            zxdg_output_v1::Event::LogicalPosition { x, y } => raw.position = Some((x, y)),
            zxdg_output_v1::Event::LogicalSize { width, height } => {
                raw.logical_size = Some((width, height))
            }
            // wl_output names are preferred; these only fill in where the compositor has the older version
            zxdg_output_v1::Event::Name { name } => {
                raw.name.get_or_insert(name);
            }
            zxdg_output_v1::Event::Description { description } => {
                raw.description.get_or_insert(description);
            }
            _ => {}
        }
    }
}
