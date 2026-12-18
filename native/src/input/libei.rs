//! Input through libei: Mutter's RemoteDesktop session hands out an EIS socket, and the helper
//! speaks the libei protocol on it as a sender. The session lives as long as the D-Bus connection.

use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::FileExt;
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use reis::ei;
use reis::event::{Connection, Device, DeviceCapability, EiEvent, EiEventConverter};
use reis::handshake::{EiHandshaker, HandshakeResp};
use reis::PendingRequestResult;
use zbus::blocking::connection::Builder as BusBuilder;
use zbus::blocking::{Connection as Bus, Proxy};
use zbus::zvariant::{OwnedFd as DbusFd, OwnedObjectPath, Value};

use super::keymap::{keysym_of, scratch_keysym, Keymap};
use super::keys::layout_of_keymap;
use super::{ensure_inside, Backend, BackendError, Keysyms, Unicode};

const DESTINATION: &str = "org.gnome.Mutter.RemoteDesktop";
/// Bounds the handshake and the arrival of the devices
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Bounds each D-Bus call of the connection, so that the three of them stay within `CONNECT_TIMEOUT`
const CALL_TIMEOUT: Duration = Duration::from_secs(3);
/// How long the compositor must be silent after the devices resume, and how many times that is awaited
const SETTLE_QUIET: Duration = Duration::from_millis(100);
const SETTLE_ROUNDS: u32 = 10;
/// How long a stalled compositor may hold up the sending of input
const FLUSH_TIMEOUT: Duration = Duration::from_secs(5);
const CLIENT_NAME: &str = "appium-linux-helper";
const MAX_KEYMAP_BYTES: usize = 1 << 20;
/// How long the keyboard device may be missing after the keymap is reset: Mutter creates it again
const KEYBOARD_TIMEOUT: Duration = Duration::from_secs(3);

struct Tracked {
    device: Device,
    resumed: bool,
    /// Between `start_emulating` and `stop_emulating`
    emulating: bool,
    /// Keys or buttons that are held; the device keeps emulating until they are released
    held: u32,
}

/// What a request does to the keys and buttons that are held
#[derive(Clone, Copy)]
enum Held {
    Same,
    Press,
    Release,
}

/// An EIS connection with the devices that the compositor offers
pub struct Libei {
    // The session is closed when the bus connection goes away, so both stay alive
    _bus: Bus,
    session: Proxy<'static>,
    /// Whether the session has `SetKeymap`, which GNOME 50 added
    can_set_keymap: bool,
    /// Set while the keymap of the session is not the compositor's own
    keymap_changed: bool,
    keymap: Option<Keymap>,
    ctx: ei::Context,
    converter: EiEventConverter,
    connection: Connection,
    devices: Vec<Tracked>,
    sequence: u32,
    layout: Option<String>,
    disconnected: bool,
}

/// Opens a session on Mutter's RemoteDesktop service and connects to its EIS socket
pub fn connect() -> Result<Box<dyn Backend>, String> {
    let deadline = Instant::now() + CONNECT_TIMEOUT;
    let bus = BusBuilder::session()
        .and_then(|builder| builder.method_timeout(CALL_TIMEOUT).build())
        .map_err(|e| format!("no session bus: {e}"))?;
    let remote_desktop = Proxy::new(
        &bus,
        DESTINATION,
        "/org/gnome/Mutter/RemoteDesktop",
        "org.gnome.Mutter.RemoteDesktop",
    )
    .map_err(|e| e.to_string())?;
    let path: OwnedObjectPath = remote_desktop
        .call("CreateSession", &())
        .map_err(|e| format!("Mutter's RemoteDesktop service is not available: {e}"))?;
    let session = Proxy::new(
        &bus,
        DESTINATION,
        path.to_owned(),
        "org.gnome.Mutter.RemoteDesktop.Session",
    )
    .map_err(|e| e.to_string())?;
    let options: HashMap<&str, Value> = HashMap::new();
    let fd: DbusFd = session
        .call("ConnectToEIS", &(options,))
        .map_err(|e| format!("cannot connect to EIS: {e}"))?;
    session
        .call_method("Start", &())
        .map_err(|e| format!("cannot start the remote desktop session: {e}"))?;
    let can_set_keymap = has_set_keymap(&bus, &path);
    let ctx = ei::Context::new(UnixStream::from(OwnedFd::from(fd))).map_err(|e| e.to_string())?;
    let resp = handshake(&ctx, deadline)?;
    let converter = EiEventConverter::new(&ctx, resp);
    let connection = converter.connection().clone();
    let mut libei = Libei {
        _bus: bus,
        session,
        can_set_keymap,
        keymap_changed: false,
        keymap: None,
        ctx,
        converter,
        connection,
        devices: Vec::new(),
        sequence: 0,
        layout: None,
        disconnected: false,
    };
    libei.wait_for_devices(deadline)?;
    libei.settle()?;
    libei.load_keymap();
    libei.reset_left_keymap();
    Ok(Box::new(libei))
}

/// A sealable memory file with the keymap, which `SetKeymap` reads as a C string
fn keymap_file(text: &str) -> std::io::Result<File> {
    let memfd = rustix::fs::memfd_create(
        "keymap",
        rustix::fs::MemfdFlags::ALLOW_SEALING | rustix::fs::MemfdFlags::CLOEXEC,
    )?;
    let mut file = File::from(memfd);
    file.write_all(text.as_bytes())?;
    file.write_all(&[0])?;
    Ok(file)
}

/// Whether the session offers `SetKeymap`; Mutter before 50 does not
fn has_set_keymap(bus: &Bus, path: &OwnedObjectPath) -> bool {
    let introspect = || -> zbus::Result<String> {
        Proxy::new(
            bus,
            DESTINATION,
            path.to_owned(),
            "org.freedesktop.DBus.Introspectable",
        )?
        .call("Introspect", &())
    };
    introspect().is_ok_and(|xml| xml.contains("\"SetKeymap\""))
}

/// The client side of the EI handshake, which gives up at the deadline
fn handshake(ctx: &ei::Context, deadline: Instant) -> Result<HandshakeResp, String> {
    let mut handshaker = EiHandshaker::new(CLIENT_NAME, ei::handshake::ContextType::Sender);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if !super::wait_readable(ctx.as_fd(), left)? {
            return Err("the EIS handshake timed out".into());
        }
        ctx.read()
            .map_err(|e| format!("EIS handshake failed: {e}"))?;
        while let Some(result) = ctx.pending_event() {
            let request = match result {
                PendingRequestResult::Request(request) => request,
                PendingRequestResult::ParseError(e) => {
                    return Err(format!("EIS handshake failed: {e}"))
                }
                PendingRequestResult::InvalidObject(id) => {
                    return Err(format!("EIS handshake failed: invalid object {id}"))
                }
            };
            if let Some(resp) = handshaker
                .handle_event(request)
                .map_err(|e| format!("EIS handshake failed: {e}"))?
            {
                return Ok(resp);
            }
        }
    }
}

impl Libei {
    /// Handles the events that are available, waiting up to `timeout` for new ones if there are none buffered
    /// Returns whether new data arrived.
    fn pump(&mut self, timeout: Duration) -> Result<bool, String> {
        // The handshake may have read more than it needed, and that data never makes the socket readable again
        self.drain()?;
        if !super::wait_readable(self.ctx.as_fd(), timeout)? {
            return Ok(false);
        }
        self.ctx
            .read()
            .map_err(|e| format!("the compositor closed the input connection: {e}"))?;
        self.drain()?;
        Ok(true)
    }

    /// Waits until the compositor has been quiet for a moment: keys that are sent right after the devices resume
    /// can be lost (measured with Mutter)
    fn settle(&mut self) -> Result<(), String> {
        for _ in 0..SETTLE_ROUNDS {
            if !self.pump(SETTLE_QUIET)? {
                break;
            }
        }
        Ok(())
    }

    fn drain(&mut self) -> Result<(), String> {
        while let Some(result) = self.ctx.pending_event() {
            match result {
                PendingRequestResult::Request(request) => self
                    .converter
                    .handle_event(request)
                    .map_err(|e| e.to_string())?,
                PendingRequestResult::ParseError(e) => {
                    eprintln!("ignoring an unparsable EIS message: {e}")
                }
                PendingRequestResult::InvalidObject(id) => {
                    eprintln!("ignoring an EIS message for the unknown object {id}")
                }
            }
        }
        while let Some(event) = self.converter.next_event() {
            self.track(event);
        }
        Ok(())
    }

    fn track(&mut self, event: EiEvent) {
        match event {
            EiEvent::Disconnected(_) => self.disconnected = true,
            EiEvent::SeatAdded(seat) => seat.seat.bind_capabilities(
                DeviceCapability::Keyboard
                    | DeviceCapability::PointerAbsolute
                    | DeviceCapability::Button
                    | DeviceCapability::Scroll,
            ),
            EiEvent::DeviceAdded(added) => self.devices.push(Tracked {
                device: added.device,
                resumed: false,
                emulating: false,
                held: 0,
            }),
            EiEvent::DeviceRemoved(removed) => self.devices.retain(|t| t.device != removed.device),
            EiEvent::DeviceResumed(resumed) => self.set_resumed(&resumed.device, true),
            EiEvent::DevicePaused(paused) => self.set_resumed(&paused.device, false),
            _ => {}
        }
        let _ = self.ctx.flush();
    }

    fn set_resumed(&mut self, device: &Device, resumed: bool) {
        if let Some(t) = self.devices.iter_mut().find(|t| &t.device == device) {
            t.resumed = resumed;
            if !resumed {
                // The server stops the emulation of a paused device and forgets what was held
                t.emulating = false;
                t.held = 0;
            }
        }
    }

    fn wait_for_devices(&mut self, deadline: Instant) -> Result<(), String> {
        while !(self.find(DeviceCapability::Keyboard).is_some()
            && self.find(DeviceCapability::PointerAbsolute).is_some())
        {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err("the compositor offered no keyboard and absolute pointer".into());
            }
            self.pump(left)?;
        }
        Ok(())
    }

    fn find(&self, capability: DeviceCapability) -> Option<&Device> {
        self.devices
            .iter()
            .find(|t| t.resumed && t.device.has_capability(capability))
            .map(|t| &t.device)
    }

    /// Resets the keymap if a helper that was killed in the middle of a text left scratch keys in it. A failure is
    /// logged and costs only the characters beyond the layout, not the input.
    fn reset_left_keymap(&mut self) {
        if !self.can_set_keymap {
            return;
        }
        if self.keymap.as_ref().is_some_and(Keymap::has_scratch) {
            match self.reset_keymap() {
                Ok(()) => self.load_keymap(),
                Err(BackendError::Lost(e) | BackendError::Failed(e) | BackendError::Invalid(e)) => {
                    eprintln!("cannot reset the keymap that an earlier helper left: {e}");
                    self.keymap = None;
                }
            }
        }
        if self.keymap.as_ref().is_some_and(|k| k.capacity() == 0) {
            eprintln!("the keymap has no free keys, so only characters of the layout can be typed");
        }
    }

    fn load_keymap(&mut self) {
        let keymap = self.read_keymap();
        self.layout = keymap.as_deref().and_then(layout_of_keymap);
        self.keymap = keymap.map(Keymap::parse);
    }

    /// The text of the XKB keymap that the compositor gave to its virtual keyboard
    fn read_keymap(&self) -> Option<String> {
        let keymap = self.find(DeviceCapability::Keyboard)?.keymap()?;
        let file = File::from(keymap.fd.try_clone().ok()?);
        let mut bytes = vec![0; (keymap.size as usize).min(MAX_KEYMAP_BYTES)];
        // read_at does not move the offset that the duplicate shares with the original descriptor
        let read = file.read_at(&mut bytes, 0).ok()?;
        Some(String::from_utf8_lossy(&bytes[..read]).into_owned())
    }

    /// Sets the keymap of the session, or resets it to the compositor's own with None
    fn set_keymap(&mut self, text: Option<&str>) -> Result<(), BackendError> {
        let failed = |e: &dyn std::fmt::Display| BackendError::Failed(format!("SetKeymap: {e}"));
        let file = text.map(keymap_file).transpose().map_err(|e| failed(&e))?;
        let mut options: HashMap<&str, Value> = HashMap::new();
        if let Some(file) = &file {
            options.insert("keymap-type", Value::U32(0));
            options.insert("xkb-keymap-format", Value::U32(1));
            options.insert(
                "xkb-keymap",
                Value::Fd(zbus::zvariant::Fd::from(file.as_fd())),
            );
            options.insert("lock-keymap", Value::Bool(false));
        }
        self.session
            .call_method("SetKeymap", &(options,))
            .map(|_| ())
            .map_err(|e| failed(&e))
    }

    /// Waits until Mutter has created the keyboard device again after a keymap change
    fn await_keyboard(&mut self) -> Result<(), BackendError> {
        let lost = |e: String| BackendError::Lost(e);
        self.settle().map_err(lost)?;
        let deadline = Instant::now() + KEYBOARD_TIMEOUT;
        while self.find(DeviceCapability::Keyboard).is_none() {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(BackendError::Lost(
                    "the compositor offered no keyboard after the keymap change".into(),
                ));
            }
            self.pump(left).map_err(lost)?;
        }
        Ok(())
    }

    /// Puts the compositor's own keymap back; the flag stays set if that fails, so that the next input call tries
    /// again (see `emulate`)
    fn reset_keymap(&mut self) -> Result<(), BackendError> {
        self.set_keymap(None)?;
        self.keymap_changed = false;
        self.await_keyboard()
    }

    /// Sends the events of `send` to the device with the capability. A device that has keys or buttons held keeps
    /// emulating until they are released, because a server may release them when the emulation stops.
    fn emulate<F>(
        &mut self,
        capability: DeviceCapability,
        held: Held,
        send: F,
    ) -> Result<(), BackendError>
    where
        F: FnOnce(&Device),
    {
        if self.keymap_changed {
            self.reset_keymap()?;
        }
        self.pump(Duration::ZERO).map_err(BackendError::Lost)?;
        if self.disconnected {
            return Err(BackendError::Lost(
                "the compositor closed the input connection".into(),
            ));
        }
        let serial = self.connection.serial();
        let tracked = self
            .devices
            .iter_mut()
            .find(|t| t.resumed && t.device.has_capability(capability))
            .ok_or_else(|| {
                BackendError::Failed("the input device is not available (paused or removed)".into())
            })?;
        let ei_device = tracked.device.device().clone();
        if !tracked.emulating {
            ei_device.start_emulating(serial, self.sequence);
            self.sequence = self.sequence.wrapping_add(1);
            tracked.emulating = true;
        }
        send(&tracked.device);
        ei_device.frame(serial, now_us());
        match held {
            Held::Press => tracked.held += 1,
            Held::Release => tracked.held = tracked.held.saturating_sub(1),
            Held::Same => {}
        }
        if tracked.held == 0 {
            ei_device.stop_emulating(serial);
            tracked.emulating = false;
        }
        self.flush_with_backpressure()
            .map_err(|e| BackendError::Lost(format!("cannot send the input: {e}")))
    }

    /// Sends the buffered events; a full socket (a stalled compositor) is waited for, within a bound
    fn flush_with_backpressure(&self) -> Result<(), String> {
        let deadline = Instant::now() + FLUSH_TIMEOUT;
        loop {
            match self.ctx.flush() {
                Ok(()) => return Ok(()),
                Err(rustix::io::Errno::AGAIN) => {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if !super::wait_writable(self.ctx.as_fd(), left)? {
                        return Err("the compositor does not take the input".into());
                    }
                }
                Err(e) => return Err(e.to_string()),
            }
        }
    }
}

impl Backend for Libei {
    fn name(&self) -> &'static str {
        "libei"
    }

    fn region(&self) -> (i32, i32, u32, u32) {
        let regions = self
            .find(DeviceCapability::PointerAbsolute)
            .map(|d| d.regions())
            .unwrap_or_default();
        if regions.is_empty() {
            return (0, 0, 0, 0);
        }
        // The union of the regions: the area that the pointer can reach
        let (x0, y0, x1, y1) =
            regions
                .iter()
                .fold((u32::MAX, u32::MAX, 0, 0), |(x0, y0, x1, y1), r| {
                    (
                        x0.min(r.x),
                        y0.min(r.y),
                        x1.max(r.x.saturating_add(r.width)),
                        y1.max(r.y.saturating_add(r.height)),
                    )
                });
        let signed = |v: u32| i32::try_from(v).unwrap_or(i32::MAX);
        (
            signed(x0),
            signed(y0),
            x1.saturating_sub(x0),
            y1.saturating_sub(y0),
        )
    }

    fn layout(&self) -> Option<String> {
        self.layout.clone()
    }

    fn pointer_move(&mut self, x: f64, y: f64) -> Result<(), BackendError> {
        // The server silently discards a position outside the regions
        ensure_inside(self.region(), x, y)?;
        self.emulate(DeviceCapability::PointerAbsolute, Held::Same, |device| {
            if let Some(pointer) = device.interface::<ei::PointerAbsolute>() {
                pointer.motion_absolute(x as f32, y as f32);
            }
        })
    }

    fn scroll(&mut self, dx: f64, dy: f64) -> Result<(), BackendError> {
        // A device without the interface would take the frame and scroll nothing, which must not look like success
        if !self
            .find(DeviceCapability::Scroll)
            .is_some_and(|device| device.interface::<ei::Scroll>().is_some())
        {
            return Err(BackendError::Failed(
                "the input device of the compositor cannot scroll".into(),
            ));
        }
        self.emulate(DeviceCapability::Scroll, Held::Same, |device| {
            if let Some(scroll) = device.interface::<ei::Scroll>() {
                scroll.scroll(dx as f32, dy as f32);
            }
        })
    }

    fn button(&mut self, code: u32, down: bool) -> Result<(), BackendError> {
        // Mutter's pointer device carries the buttons; other servers may use a separate device
        let held = if down { Held::Press } else { Held::Release };
        self.emulate(DeviceCapability::Button, held, |device| {
            if let Some(button) = device.interface::<ei::Button>() {
                let state = if down {
                    ei::button::ButtonState::Press
                } else {
                    ei::button::ButtonState::Released
                };
                button.button(code, state);
            }
        })
    }

    fn key(&mut self, code: u32, down: bool) -> Result<(), BackendError> {
        let held = if down { Held::Press } else { Held::Release };
        self.emulate(DeviceCapability::Keyboard, held, |device| {
            if let Some(keyboard) = device.interface::<ei::Keyboard>() {
                let state = if down {
                    ei::keyboard::KeyState::Press
                } else {
                    ei::keyboard::KeyState::Released
                };
                keyboard.key(code, state);
            }
        })
    }

    fn get_keysyms(&self) -> Option<&dyn Keysyms> {
        Some(self)
    }

    fn get_keysyms_mut(&mut self) -> Option<&mut dyn Keysyms> {
        Some(self)
    }
}

impl Keysyms for Libei {
    fn unicode(&self) -> Unicode {
        match &self.keymap {
            Some(keymap) if self.can_set_keymap && keymap.capacity() > 0 => Unicode::Any,
            Some(_) => Unicode::Layout,
            None => Unicode::None,
        }
    }

    fn can_keysym(&self, c: char) -> bool {
        let Some(keymap) = &self.keymap else {
            return false;
        };
        let Some(keysym) = keysym_of(c) else {
            return false;
        };
        keymap.has(keysym) || self.unicode() == Unicode::Any
    }

    fn keysym_keeps_held(&self, c: char) -> bool {
        !self.needs_key(c)
    }

    fn needs_key(&self, c: char) -> bool {
        let has = |k| self.keymap.as_ref().is_some_and(|m| m.has(k));
        !keysym_of(c).is_some_and(has)
    }

    fn keysym_batch(&self) -> usize {
        match &self.keymap {
            Some(keymap) if self.unicode() == Unicode::Any => keymap.capacity(),
            _ => usize::MAX,
        }
    }

    /// The key events go through EIS, which does not keep their order with the keysyms of the session
    fn mixes_codes_and_keysyms(&self) -> bool {
        false
    }

    fn prepare_keysyms(&mut self, chars: &[char]) -> Result<(), BackendError> {
        let Some(keymap) = &self.keymap else {
            return Ok(());
        };
        let missing: Vec<char> = chars
            .iter()
            .copied()
            .filter(|&c| !keysym_of(c).is_some_and(|k| keymap.has(k)))
            .collect();
        if missing.is_empty() {
            return Ok(());
        }
        let text = keymap.with_scratch(&missing).ok_or_else(|| {
            BackendError::Invalid("the text has more new characters than one keymap holds".into())
        })?;
        // Set the flag first: a failure may have changed the keymap
        self.keymap_changed = true;
        self.set_keymap(Some(&text))
    }

    fn keysym(&mut self, c: char) -> Result<(), BackendError> {
        let keymap = self.keymap.as_ref();
        let layout_keysym = keysym_of(c).filter(|&k| keymap.is_some_and(|m| m.has(k)));
        // A character that no key has is on a scratch key, set by `prepare_keysyms`
        let keysym = layout_keysym.unwrap_or_else(|| scratch_keysym(c));
        for down in [true, false] {
            self.session
                .call_method("NotifyKeyboardKeysym", &(keysym, down))
                .map_err(|e| BackendError::Failed(format!("NotifyKeyboardKeysym: {e}")))?;
        }
        Ok(())
    }

    fn finish_keysyms(&mut self) -> Result<(), BackendError> {
        if self.keymap_changed {
            self.reset_keymap()?;
        }
        Ok(())
    }
}

impl Drop for Libei {
    /// The keymap outlives the session that set it
    fn drop(&mut self) {
        if self.keymap_changed {
            let _ = self.set_keymap(None);
        }
    }
}

/// Microseconds of CLOCK_MONOTONIC, which is what the frame timestamps of libei are in
#[allow(clippy::cast_sign_loss)]
fn now_us() -> u64 {
    let time = rustix::time::clock_gettime(rustix::time::ClockId::Monotonic);
    time.tv_sec as u64 * 1_000_000 + time.tv_nsec as u64 / 1_000
}
