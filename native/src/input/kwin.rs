//! Input through KWin's `org_kde_kwin_fake_input` Wayland protocol. KWin ignores the requests of a client that it
//! does not trust, without an error; a session that the driver starts itself sets
//! `KWIN_WAYLAND_NO_PERMISSION_CHECKS=1` (see `scripts/ci/headless-kwin.sh`).

use std::fs::File;
use std::os::fd::OwnedFd;
use std::os::unix::fs::FileExt;
use std::thread::sleep;
use std::time::{Duration, Instant};

use wayland_client::globals::{registry_queue_init, GlobalListContents};
use wayland_client::protocol::wl_keyboard::{self, KeymapFormat, WlKeyboard};
use wayland_client::protocol::wl_output::WlOutput;
use wayland_client::protocol::wl_registry::WlRegistry;
use wayland_client::protocol::wl_seat::{self, Capability, WlSeat};
use wayland_client::{Connection, Dispatch, EventQueue, QueueHandle, WEnum};
use wayland_protocols::xdg::xdg_output::zv1::client::zxdg_output_manager_v1::ZxdgOutputManagerV1;
use wayland_protocols::xdg::xdg_output::zv1::client::zxdg_output_v1::{self, ZxdgOutputV1};
use wayland_protocols_plasma::fake_input::client::org_kde_kwin_fake_input::OrgKdeKwinFakeInput;

use super::keys::layout_of_keymap;
use super::{ensure_inside, Backend, BackendError};

const CLIENT_NAME: &str = "appium-linux-helper";
const MAX_KEYMAP_BYTES: usize = 1 << 20;
const PRESSED: u32 = 1;
const RELEASED: u32 = 0;
/// A client misses a press that follows a pointer move too closely: it has not got the pointer enter event yet.
/// A press is 50 ms too early and 100 ms is enough, measured with KCalc under KWin.
const POINTER_SETTLE: Duration = Duration::from_millis(150);

/// The logical position and size of an output; the parts arrive in separate events
#[derive(Default, Clone, Copy)]
struct OutputArea {
    position: Option<(i32, i32)>,
    size: Option<(i32, i32)>,
}

#[derive(Default)]
struct State {
    outputs: Vec<OutputArea>,
    layout: Option<String>,
}

/// A connection to the Wayland display of KWin, with its fake input interface
pub struct Kwin {
    queue: EventQueue<State>,
    state: State,
    fake_input: OrgKdeKwinFakeInput,
    last_motion: Option<Instant>,
    // Keeps the objects whose events are still needed
    _connection: Connection,
}

/// Connects to the Wayland display of the session and binds KWin's fake input interface
pub fn connect() -> Result<Box<dyn Backend>, String> {
    let connection = Connection::connect_to_env()
        .map_err(|e| format!("no Wayland display to connect to: {e}"))?;
    let (globals, mut queue) = registry_queue_init::<State>(&connection)
        .map_err(|e| format!("cannot read the Wayland globals: {e}"))?;
    let qh = queue.handle();
    let fake_input: OrgKdeKwinFakeInput = globals.bind(&qh, 1..=5, ()).map_err(|_| {
        "the compositor does not offer org_kde_kwin_fake_input, so it is not KWin".to_string()
    })?;
    fake_input.authenticate(CLIENT_NAME.into(), "UI test automation".into());

    let mut state = State::default();
    let manager: Option<ZxdgOutputManagerV1> = globals.bind(&qh, 1..=3, ()).ok();
    let outputs = globals
        .contents()
        .clone_list()
        .into_iter()
        .filter(|g| g.interface == "wl_output");
    for (index, global) in outputs.enumerate() {
        let output: WlOutput = globals
            .registry()
            .bind(global.name, global.version.min(4), &qh, ());
        state.outputs.push(OutputArea::default());
        if let Some(manager) = &manager {
            manager.get_xdg_output(&output, &qh, index);
        }
    }
    // Only a seat with a keyboard sends the keymap; the layout is optional
    let _seat: Option<WlSeat> = globals.bind(&qh, 1..=7, ()).ok();
    // The first round trip delivers the events of the objects bound above, the second those that they trigger
    for _ in 0..2 {
        queue
            .roundtrip(&mut state)
            .map_err(|e| format!("the Wayland connection failed: {e}"))?;
    }
    if state.outputs.iter().all(|o| area(o).is_none()) {
        return Err("the compositor reports no output with a size".into());
    }
    Ok(Box::new(Kwin {
        queue,
        state,
        fake_input,
        last_motion: None,
        _connection: connection,
    }))
}

fn area(output: &OutputArea) -> Option<(i32, i32, i32, i32)> {
    let ((x, y), (width, height)) = (output.position?, output.size?);
    Some((x, y, width, height))
}

impl Kwin {
    /// Sends the requests, then waits until the compositor has handled them, which also reports a broken connection
    fn send(&mut self, requests: impl FnOnce(&OrgKdeKwinFakeInput)) -> Result<(), BackendError> {
        requests(&self.fake_input);
        self.queue
            .roundtrip(&mut self.state)
            .map(|_| ())
            .map_err(|e| BackendError::Lost(format!("the Wayland connection failed: {e}")))
    }
}

impl Backend for Kwin {
    fn name(&self) -> &'static str {
        "kwin"
    }

    fn region(&self) -> (i32, i32, u32, u32) {
        // The union of the outputs: the area that the pointer can reach
        let areas = self.state.outputs.iter().filter_map(area);
        let (x0, y0, x1, y1) = areas.fold(
            (i32::MAX, i32::MAX, i32::MIN, i32::MIN),
            |(x0, y0, x1, y1), (x, y, w, h)| {
                (
                    x0.min(x),
                    y0.min(y),
                    x1.max(x.saturating_add(w)),
                    y1.max(y.saturating_add(h)),
                )
            },
        );
        if x0 > x1 || y0 > y1 {
            return (0, 0, 0, 0);
        }
        let extent =
            |from: i32, to: i32| u32::try_from(i64::from(to) - i64::from(from)).unwrap_or(0);
        (x0, y0, extent(x0, x1), extent(y0, y1))
    }

    fn layout(&self) -> Option<String> {
        self.state.layout.clone()
    }

    fn pointer_move(&mut self, x: f64, y: f64) -> Result<(), BackendError> {
        ensure_inside(self.region(), x, y)?;
        self.send(|fake_input| fake_input.pointer_motion_absolute(x, y))?;
        self.last_motion = Some(Instant::now());
        Ok(())
    }

    fn button(&mut self, code: u32, down: bool) -> Result<(), BackendError> {
        if down {
            if let Some(wait) = self.last_motion.and_then(|at| settle_wait(at.elapsed())) {
                sleep(wait);
            }
        }
        let state = if down { PRESSED } else { RELEASED };
        self.send(|fake_input| fake_input.button(code, state))
    }

    fn key(&mut self, code: u32, down: bool) -> Result<(), BackendError> {
        let state = if down { PRESSED } else { RELEASED };
        self.send(|fake_input| fake_input.keyboard_key(code, state))
    }
}

/// How much longer to wait before a press, given the time since the pointer moved
fn settle_wait(since_motion: Duration) -> Option<Duration> {
    POINTER_SETTLE
        .checked_sub(since_motion)
        .filter(|d| !d.is_zero())
}

impl Dispatch<WlRegistry, GlobalListContents> for State {
    fn event(
        _: &mut Self,
        _: &WlRegistry,
        _: <WlRegistry as wayland_client::Proxy>::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<OrgKdeKwinFakeInput, ()> for State {
    fn event(
        _: &mut Self,
        _: &OrgKdeKwinFakeInput,
        _: <OrgKdeKwinFakeInput as wayland_client::Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<WlOutput, ()> for State {
    fn event(
        _: &mut Self,
        _: &WlOutput,
        _: <WlOutput as wayland_client::Proxy>::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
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

impl Dispatch<ZxdgOutputV1, usize> for State {
    fn event(
        state: &mut Self,
        _: &ZxdgOutputV1,
        event: zxdg_output_v1::Event,
        index: &usize,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let Some(output) = state.outputs.get_mut(*index) else {
            return;
        };
        match event {
            zxdg_output_v1::Event::LogicalPosition { x, y } => output.position = Some((x, y)),
            zxdg_output_v1::Event::LogicalSize { width, height } => {
                output.size = Some((width, height))
            }
            _ => {}
        }
    }
}

impl Dispatch<WlSeat, ()> for State {
    fn event(
        _: &mut Self,
        seat: &WlSeat,
        event: wl_seat::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        if let wl_seat::Event::Capabilities {
            capabilities: WEnum::Value(capabilities),
        } = event
        {
            if capabilities.contains(Capability::Keyboard) {
                seat.get_keyboard(qh, ());
            }
        }
    }
}

impl Dispatch<WlKeyboard, ()> for State {
    fn event(
        state: &mut Self,
        _: &WlKeyboard,
        event: wl_keyboard::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wl_keyboard::Event::Keymap {
            format: WEnum::Value(KeymapFormat::XkbV1),
            fd,
            size,
        } = event
        {
            state.layout = read_layout(fd, size);
        }
    }
}

fn read_layout(fd: OwnedFd, size: u32) -> Option<String> {
    let file = File::from(fd);
    let mut bytes = vec![0; (size as usize).min(MAX_KEYMAP_BYTES)];
    let read = file.read_at(&mut bytes, 0).ok()?;
    layout_of_keymap(&String::from_utf8_lossy(&bytes[..read]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_only_for_the_rest_of_the_settle_time() {
        assert_eq!(settle_wait(Duration::ZERO), Some(POINTER_SETTLE));
        assert_eq!(
            settle_wait(Duration::from_millis(100)),
            Some(Duration::from_millis(50))
        );
        assert_eq!(settle_wait(POINTER_SETTLE), None);
        assert_eq!(settle_wait(Duration::from_secs(5)), None);
    }
}
