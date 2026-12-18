//! Input through KWin's `org_kde_kwin_fake_input` Wayland protocol. KWin 6.0 to 6.7 offers the interface only to a
//! trusted client, so a session that the driver starts itself sets `KWIN_WAYLAND_NO_PERMISSION_CHECKS=1`
//! (see `scripts/ci/headless-kwin.sh`).

use std::fs::File;
use std::os::fd::OwnedFd;
use std::os::unix::fs::FileExt;
use std::thread::sleep;
use std::time::{Duration, Instant};

use wayland_client::backend::WaylandError;
use wayland_client::globals::{registry_queue_init, GlobalListContents};
use wayland_client::protocol::wl_callback::{self, WlCallback};
use wayland_client::protocol::wl_keyboard::{self, KeymapFormat, WlKeyboard};
use wayland_client::protocol::wl_output::WlOutput;
use wayland_client::protocol::wl_registry::{self, WlRegistry};
use wayland_client::protocol::wl_seat::{self, Capability, WlSeat};
use wayland_client::{Connection, Dispatch, EventQueue, Proxy, QueueHandle, WEnum};
use wayland_protocols::xdg::xdg_output::zv1::client::zxdg_output_manager_v1::ZxdgOutputManagerV1;
use wayland_protocols::xdg::xdg_output::zv1::client::zxdg_output_v1::{self, ZxdgOutputV1};

use zbus::blocking::connection::Builder as BusBuilder;
use zbus::blocking::Proxy as BusProxy;

use super::fake_input::org_kde_kwin_fake_input::OrgKdeKwinFakeInput;
use super::keymap::{keysym_of, Keymap};
use super::keys::layout_of_keymap;
use super::{ensure_inside, wait_readable, Backend, BackendError, Keysyms, Unicode};

const CLIENT_NAME: &str = "appium-linux-helper";
const MAX_KEYMAP_BYTES: usize = 1 << 20;
/// The axes of a `wl_pointer`
const AXIS_VERTICAL: u32 = 0;
const AXIS_HORIZONTAL: u32 = 1;
const PRESSED: u32 = 1;
const RELEASED: u32 = 0;
/// An empirical wait: Qt clients such as KCalc miss a press that follows a pointer move too closely (50 ms was
/// too early, 100 ms enough). KWin sends the pointer enter before the press, so it is not a compositor delay.
const POINTER_SETTLE: Duration = Duration::from_millis(150);
/// How long the compositor may take to answer; a hung one is reported as lost
const ROUNDTRIP_TIMEOUT: Duration = Duration::from_secs(5);
/// The key requests that are queued before the compositor has to confirm them
const BATCH: u32 = 64;
/// The version of the interface that has `keyboard_keysym` (KWin 6.5)
const KEYSYM_VERSION: u32 = 6;
/// The first KWin that gives a keysym without a key a scratch key: the 6.6 beta, which is tagged 6.5.90; 6.5.0 to
/// 6.5.6 only type the keysyms that a key has
const SCRATCH_KEYS_FROM: (u32, u32, u32) = (6, 5, 90);
/// How long the KWin version may take to read; the D-Bus setup has no timeout of its own
const VERSION_TIMEOUT: Duration = Duration::from_secs(3);

/// The logical position and size of an output; the parts arrive in separate events
#[derive(Default, Clone, Copy)]
struct OutputArea {
    position: Option<(i32, i32)>,
    size: Option<(i32, i32)>,
}

/// An output of the compositor, identified by the registry name of its global
struct Output {
    name: u32,
    wl_output: WlOutput,
    xdg_output: Option<ZxdgOutputV1>,
    area: OutputArea,
}

#[derive(Default)]
struct State {
    outputs: Vec<Output>,
    xdg_manager: Option<ZxdgOutputManagerV1>,
    keyboard: Option<WlKeyboard>,
    layout: Option<String>,
    keymap: Option<Keymap>,
    /// Set when the compositor has answered the last `wl_display.sync`
    synced: bool,
}

impl State {
    fn add_output(
        &mut self,
        registry: &WlRegistry,
        name: u32,
        version: u32,
        qh: &QueueHandle<Self>,
    ) {
        let wl_output: WlOutput = registry.bind(name, version.min(4), qh, ());
        let xdg_output = self
            .xdg_manager
            .as_ref()
            .map(|manager| manager.get_xdg_output(&wl_output, qh, name));
        self.outputs.push(Output {
            name,
            wl_output,
            xdg_output,
            area: OutputArea::default(),
        });
    }

    fn remove_output(&mut self, name: u32) {
        let Some(index) = self.outputs.iter().position(|o| o.name == name) else {
            return;
        };
        let output = self.outputs.remove(index);
        if let Some(xdg_output) = output.xdg_output {
            xdg_output.destroy();
        }
        if output.wl_output.version() >= 3 {
            output.wl_output.release();
        }
    }
}

/// A connection to the Wayland display of KWin, with its fake input interface
pub struct Kwin {
    queue: EventQueue<State>,
    state: State,
    fake_input: OrgKdeKwinFakeInput,
    connection: Connection,
    last_motion: Option<Instant>,
    last_position: Option<(f64, f64)>,
    /// Requests sent since the compositor last confirmed
    pending: u32,
    /// The version of KWin, if it could be read
    version: Option<(u32, u32, u32)>,
}

/// Connects to the Wayland display of the session and binds KWin's fake input interface
pub fn connect() -> Result<Box<dyn Backend>, String> {
    let connection = Connection::connect_to_env()
        .map_err(|e| format!("no Wayland display to connect to: {e}"))?;
    let (globals, mut queue) = registry_queue_init::<State>(&connection)
        .map_err(|e| format!("cannot read the Wayland globals: {e}"))?;
    let qh = queue.handle();
    // pointer_motion_absolute needs version 3, keyboard_key version 4 and keyboard_keysym version 6
    let fake_input: OrgKdeKwinFakeInput = globals.bind(&qh, 4..=6, ()).map_err(|_| {
        "org_kde_kwin_fake_input is not offered: the compositor is not KWin, or KWin does not permit this client \
         (set KWIN_WAYLAND_NO_PERMISSION_CHECKS=1 for it, or list the interface in the client's desktop file: \
         `appium driver run linux configure-kde-session` writes it)"
            .to_string()
    })?;
    fake_input.authenticate(CLIENT_NAME.into(), "UI test automation".into());

    let mut state = State {
        xdg_manager: globals.bind(&qh, 1..=3, ()).ok(),
        ..State::default()
    };
    for global in globals
        .contents()
        .clone_list()
        .into_iter()
        .filter(|g| g.interface == "wl_output")
    {
        state.add_output(globals.registry(), global.name, global.version, &qh);
    }
    // Only a seat with a keyboard sends the keymap; the layout is optional
    let _seat: Option<WlSeat> = globals.bind(&qh, 1..=7, ()).ok();
    // The first round trip delivers the events of the objects bound above, the second those that they trigger
    for _ in 0..2 {
        roundtrip(&connection, &mut queue, &mut state)?;
    }
    if state.outputs.iter().all(|o| area(&o.area).is_none()) {
        return Err("the compositor reports no output with a size".into());
    }
    Ok(Box::new(Kwin {
        queue,
        state,
        fake_input,
        connection,
        last_motion: None,
        last_position: None,
        pending: 0,
        version: read_version_logged(),
    }))
}

fn read_version_logged() -> Option<(u32, u32, u32)> {
    let version = read_kwin_version();
    if version.is_none() {
        eprintln!("cannot read the KWin version: characters beyond the layout are not typed");
    }
    version
}

/// Whether a keysym that a key has keeps the held modifiers. KWin 6.5 never reset them, 6.6.0 to 6.6.5 do, and 6.6.6
/// and 6.7.0 or later keep them again (KDE bug 519690); the betas in between are not known to have the fix.
fn keeps_modifiers(version: (u32, u32, u32)) -> bool {
    !((6, 5, 90)..(6, 7, 0)).contains(&version) || ((6, 6, 6)..(6, 6, 90)).contains(&version)
}

/// Reads the version of KWin, within `VERSION_TIMEOUT`
fn read_kwin_version() -> Option<(u32, u32, u32)> {
    let (sender, receiver) = std::sync::mpsc::channel();
    // A thread bounds the bus setup, which has no timeout; one that hangs is left behind
    std::thread::spawn(move || {
        let _ = sender.send(query_kwin_version());
    });
    receiver.recv_timeout(VERSION_TIMEOUT).ok().flatten()
}

/// Reads the version from KWin's support information; the Wayland interface has the same version in 6.5 and 6.6
fn query_kwin_version() -> Option<(u32, u32, u32)> {
    let bus = BusBuilder::session()
        .ok()?
        .method_timeout(ROUNDTRIP_TIMEOUT)
        .build()
        .ok()?;
    let kwin = BusProxy::new(&bus, "org.kde.KWin", "/KWin", "org.kde.KWin").ok()?;
    let info: String = kwin.call("supportInformation", &()).ok()?;
    parse_version(&info)
}

/// The version in the support information of KWin, e.g. `KWin version: 6.6.7`
fn parse_version(info: &str) -> Option<(u32, u32, u32)> {
    let version = info
        .lines()
        .find_map(|line| line.strip_prefix("KWin version: "))?;
    let mut numbers = version
        .split(|c: char| !c.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .map(|part| part.parse().ok());
    Some((
        numbers.next()??,
        numbers.next()??,
        numbers.next().flatten().unwrap_or(0),
    ))
}

fn area(output: &OutputArea) -> Option<(i32, i32, i32, i32)> {
    let ((x, y), (width, height)) = (output.position?, output.size?);
    Some((x, y, width, height))
}

/// Waits until the compositor has handled all requests, which also reports a broken or hung connection
fn roundtrip(
    connection: &Connection,
    queue: &mut EventQueue<State>,
    state: &mut State,
) -> Result<(), String> {
    let failed = |e: &dyn std::fmt::Display| format!("the Wayland connection failed: {e}");
    let deadline = Instant::now() + ROUNDTRIP_TIMEOUT;
    state.synced = false;
    connection.display().sync(&queue.handle(), ());
    loop {
        queue.dispatch_pending(state).map_err(|e| failed(&e))?;
        if state.synced {
            return Ok(());
        }
        // A full socket buffer is retried by the next round
        match queue.flush() {
            Ok(()) => {}
            Err(WaylandError::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(e) => return Err(failed(&e)),
        }
        let Some(guard) = queue.prepare_read() else {
            continue;
        };
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("the compositor did not answer in time".into());
        }
        if wait_readable(guard.connection_fd(), left)? {
            match guard.read() {
                Ok(_) => {}
                Err(WaylandError::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(e) => return Err(failed(&e)),
            }
        }
    }
}

impl Kwin {
    /// Sends the requests and waits until the compositor has handled them
    fn send(&mut self, requests: impl FnOnce(&OrgKdeKwinFakeInput)) -> Result<(), BackendError> {
        requests(&self.fake_input);
        self.confirm()
    }

    /// Queues the requests; the compositor confirms them after a batch or at the next `flush`
    fn queue_request(
        &mut self,
        requests: impl FnOnce(&OrgKdeKwinFakeInput),
    ) -> Result<(), BackendError> {
        requests(&self.fake_input);
        self.pending += 1;
        if self.pending >= BATCH {
            self.confirm()?;
        }
        Ok(())
    }

    /// Whether a key of the layout types the keysym
    fn has_key(&self, keysym: u32) -> bool {
        self.state.keymap.as_ref().is_some_and(|m| m.has(keysym))
    }

    fn confirm(&mut self) -> Result<(), BackendError> {
        self.pending = 0;
        roundtrip(&self.connection, &mut self.queue, &mut self.state).map_err(BackendError::Lost)
    }
}

impl Backend for Kwin {
    fn name(&self) -> &'static str {
        "kwin"
    }

    fn region(&self) -> (i32, i32, u32, u32) {
        // The union of the outputs: the area that the pointer can reach
        let areas = self.state.outputs.iter().filter_map(|o| area(&o.area));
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
        // Only a changed position needs time to settle
        if self.last_position != Some((x, y)) {
            self.last_position = Some((x, y));
            self.last_motion = Some(Instant::now());
        }
        Ok(())
    }

    fn scroll(&mut self, dx: f64, dy: f64) -> Result<(), BackendError> {
        // Like a press, a scroll goes to the window under the pointer, which has to have seen the pointer arrive;
        // only the first step after a move waits, the steps that follow find the pointer at rest
        if let Some(at) = self.last_motion.take() {
            if let Some(wait) = settle_wait(at.elapsed()) {
                sleep(wait);
            }
        }
        self.send(|fake_input| {
            if dy != 0.0 {
                fake_input.axis(AXIS_VERTICAL, dy);
            }
            if dx != 0.0 {
                fake_input.axis(AXIS_HORIZONTAL, dx);
            }
        })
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
        self.queue_request(|fake_input| fake_input.keyboard_key(code, state))
    }

    fn flush(&mut self) -> Result<(), BackendError> {
        if self.pending > 0 {
            self.confirm()?;
        }
        Ok(())
    }

    fn get_keysyms(&self) -> Option<&dyn Keysyms> {
        Some(self)
    }

    fn get_keysyms_mut(&mut self) -> Option<&mut dyn Keysyms> {
        Some(self)
    }
}

impl Keysyms for Kwin {
    fn unicode(&self) -> Unicode {
        if self.fake_input.version() < KEYSYM_VERSION {
            Unicode::None
        } else if self.version.is_some_and(|v| v >= SCRATCH_KEYS_FROM) {
            Unicode::Any
        } else {
            // KWin 6.5 drops a keysym that no key has, and an unknown version may be that
            Unicode::Layout
        }
    }

    fn can_keysym(&self, c: char) -> bool {
        let Some(keysym) = keysym_of(c) else {
            return false;
        };
        match self.unicode() {
            Unicode::None => false,
            Unicode::Layout => self.has_key(keysym),
            Unicode::Any => true,
        }
    }

    fn layout_only_reason(&self) -> Option<String> {
        Some(match self.version {
            Some((major, minor, patch)) => {
                format!("KWin {major}.{minor}.{patch} is older than 6.5.90")
            }
            None => "the KWin version could not be read".into(),
        })
    }

    fn keysym_keeps_held(&self, c: char) -> bool {
        self.version.is_some_and(keeps_modifiers) && keysym_of(c).is_some_and(|k| self.has_key(k))
    }

    /// KWin gives the keysyms their keys itself
    fn prepare_keysyms(&mut self, _chars: &[char]) -> Result<(), BackendError> {
        Ok(())
    }

    fn finish_keysyms(&mut self) -> Result<(), BackendError> {
        Ok(())
    }

    /// KWin gives a character without a key a scratch key of its own, and releases it again
    fn keysym(&mut self, c: char) -> Result<(), BackendError> {
        let keysym = keysym_of(c)
            .ok_or_else(|| BackendError::Invalid(format!("cannot type {c:?}: it has no keysym")))?;
        // The release goes with the press: a keysym that is left down repeats
        self.queue_request(|fake_input| fake_input.keyboard_keysym(keysym, PRESSED))?;
        self.queue_request(|fake_input| fake_input.keyboard_keysym(keysym, RELEASED))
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
        state: &mut Self,
        registry: &WlRegistry,
        event: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        match event {
            wl_registry::Event::Global {
                name,
                interface,
                version,
            } if interface == "wl_output" => state.add_output(registry, name, version, qh),
            wl_registry::Event::GlobalRemove { name } => state.remove_output(name),
            _ => {}
        }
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

impl Dispatch<ZxdgOutputV1, u32> for State {
    fn event(
        state: &mut Self,
        _: &ZxdgOutputV1,
        event: zxdg_output_v1::Event,
        name: &u32,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let Some(output) = state.outputs.iter_mut().find(|o| o.name == *name) else {
            return;
        };
        match event {
            zxdg_output_v1::Event::LogicalPosition { x, y } => output.area.position = Some((x, y)),
            zxdg_output_v1::Event::LogicalSize { width, height } => {
                output.area.size = Some((width, height))
            }
            _ => {}
        }
    }
}

impl Dispatch<WlSeat, ()> for State {
    fn event(
        state: &mut Self,
        seat: &WlSeat,
        event: wl_seat::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        let wl_seat::Event::Capabilities {
            capabilities: WEnum::Value(capabilities),
        } = event
        else {
            return;
        };
        // The capabilities are sent again when they change; keep one keyboard object
        match (capabilities.contains(Capability::Keyboard), &state.keyboard) {
            (true, None) => state.keyboard = Some(seat.get_keyboard(qh, ())),
            (false, Some(_)) => {
                if let Some(keyboard) = state.keyboard.take() {
                    if keyboard.version() >= 3 {
                        keyboard.release();
                    }
                }
                state.layout = None;
                state.keymap = None;
            }
            _ => {}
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
            let text = read_keymap(fd, size);
            state.layout = text.as_deref().and_then(layout_of_keymap);
            state.keymap = text.map(Keymap::parse);
        }
    }
}

fn read_keymap(fd: OwnedFd, size: u32) -> Option<String> {
    let file = File::from(fd);
    let mut bytes = vec![0; (size as usize).min(MAX_KEYMAP_BYTES)];
    let read = file.read_at(&mut bytes, 0).ok()?;
    Some(String::from_utf8_lossy(&bytes[..read]).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_version_of_kwin() {
        let info = "Version\n=======\nKWin version: 6.6.7\nQt Version: 6.10.2\n";
        assert_eq!(parse_version(info), Some((6, 6, 7)));
        assert_eq!(parse_version("KWin version: 6.7.91"), Some((6, 7, 91)));
        assert_eq!(parse_version("KWin version: 6.8"), Some((6, 8, 0)));
        assert_eq!(parse_version("Qt Version: 6.10.2"), None);
    }

    #[test]
    fn knows_the_kwin_versions_that_keep_held_modifiers() {
        for (version, keeps) in [
            ((6, 5, 6), true),
            ((6, 5, 90), false),
            ((6, 6, 0), false),
            ((6, 6, 5), false),
            ((6, 6, 6), true),
            ((6, 6, 7), true),
            ((6, 6, 90), false),
            ((6, 7, 0), true),
            ((6, 7, 6), true),
            ((6, 8, 0), true),
        ] {
            assert_eq!(keeps_modifiers(version), keeps, "{version:?}");
        }
    }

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
