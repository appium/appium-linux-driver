//! Input through libei: Mutter's RemoteDesktop session hands out an EIS socket, and the helper
//! speaks the libei protocol on it as a sender. The session lives as long as the D-Bus connection.

use std::collections::HashMap;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reis::ei;
use reis::event::{Connection, Device, DeviceCapability, EiEvent, EiEventConverter};
use reis::handshake::ei_handshake_blocking;
use reis::PendingRequestResult;
use rustix::event::{poll, PollFd, PollFlags};
use zbus::blocking::{Connection as Bus, Proxy};
use zbus::zvariant::{OwnedFd as DbusFd, OwnedObjectPath, Value};

use super::Backend;

const DESTINATION: &str = "org.gnome.Mutter.RemoteDesktop";
const SETUP_TIMEOUT: Duration = Duration::from_secs(10);
const CLIENT_NAME: &str = "appium-linux-helper";

struct Tracked {
    device: Device,
    resumed: bool,
}

/// An EIS connection with the devices that the compositor offers
pub struct Libei {
    // The session is closed when the bus connection goes away, so both stay alive
    _bus: Bus,
    _session: Proxy<'static>,
    ctx: ei::Context,
    converter: EiEventConverter,
    connection: Connection,
    devices: Vec<Tracked>,
    sequence: u32,
}

/// Opens a session on Mutter's RemoteDesktop service and connects to its EIS socket
pub fn connect() -> Result<Box<dyn Backend>, String> {
    let bus = Bus::session().map_err(|e| format!("no session bus: {e}"))?;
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
    let socket = UnixStream::from(OwnedFd::from(fd));
    let ctx = ei::Context::new(socket).map_err(|e| e.to_string())?;
    let resp = ei_handshake_blocking(&ctx, CLIENT_NAME, ei::handshake::ContextType::Sender)
        .map_err(|e| format!("EIS handshake failed: {e}"))?;
    let converter = EiEventConverter::new(&ctx, resp);
    let connection = converter.connection().clone();
    let mut libei = Libei {
        _bus: bus,
        _session: session,
        ctx,
        converter,
        connection,
        devices: Vec::new(),
        sequence: 0,
    };
    libei.wait_for_devices()?;
    Ok(Box::new(libei))
}

impl Libei {
    /// Handles the events that are available, waiting up to `timeout` for new ones if there are none buffered
    fn pump(&mut self, timeout: Duration) -> Result<(), String> {
        // The handshake may have read more than it needed, and that data never makes the socket readable again
        self.drain()?;
        let ready = {
            let fd = self.ctx.as_fd();
            let mut fds = [PollFd::new(&fd, PollFlags::IN)];
            let timeout = rustix::event::Timespec {
                tv_sec: timeout.as_secs() as _,
                tv_nsec: timeout.subsec_nanos() as _,
            };
            poll(&mut fds, Some(&timeout)).map_err(|e| e.to_string())? > 0
        };
        if ready {
            self.ctx
                .read()
                .map_err(|e| format!("the compositor closed the input connection: {e}"))?;
            self.drain()?;
        }
        Ok(())
    }

    fn drain(&mut self) -> Result<(), String> {
        while let Some(result) = self.ctx.pending_event() {
            if let PendingRequestResult::Request(request) = result {
                self.converter
                    .handle_event(request)
                    .map_err(|e| e.to_string())?;
            }
        }
        while let Some(event) = self.converter.next_event() {
            self.track(event);
        }
        Ok(())
    }

    fn track(&mut self, event: EiEvent) {
        match event {
            EiEvent::SeatAdded(seat) => seat.seat.bind_capabilities(
                DeviceCapability::Keyboard
                    | DeviceCapability::PointerAbsolute
                    | DeviceCapability::Button,
            ),
            EiEvent::DeviceAdded(added) => self.devices.push(Tracked {
                device: added.device,
                resumed: false,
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
        }
    }

    fn wait_for_devices(&mut self) -> Result<(), String> {
        let deadline = Instant::now() + SETUP_TIMEOUT;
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

    /// Runs `send` between start and stop of emulation on the device with the capability
    fn emulate<F>(&mut self, capability: DeviceCapability, send: F) -> Result<(), String>
    where
        F: FnOnce(&Device),
    {
        self.pump(Duration::ZERO)?;
        let device = self
            .find(capability)
            .ok_or("the input device is not available (paused or removed)")?
            .clone();
        let serial = self.connection.serial();
        let ei_device = device.device();
        ei_device.start_emulating(serial, self.sequence);
        self.sequence = self.sequence.wrapping_add(1);
        send(&device);
        ei_device.frame(serial, now_us());
        ei_device.stop_emulating(serial);
        self.ctx
            .flush()
            .map_err(|e| format!("cannot send the input: {e}"))
    }
}

impl Backend for Libei {
    fn name(&self) -> &'static str {
        "libei"
    }

    fn region(&self) -> (u32, u32, u32, u32) {
        let regions = self
            .find(DeviceCapability::PointerAbsolute)
            .map(|d| d.regions())
            .unwrap_or_default();
        // The union of the regions: the area that the pointer can reach
        let (x0, y0, x1, y1) =
            regions
                .iter()
                .fold((u32::MAX, u32::MAX, 0, 0), |(x0, y0, x1, y1), r| {
                    (
                        x0.min(r.x),
                        y0.min(r.y),
                        x1.max(r.x + r.width),
                        y1.max(r.y + r.height),
                    )
                });
        if regions.is_empty() {
            (0, 0, 0, 0)
        } else {
            (x0, y0, x1 - x0, y1 - y0)
        }
    }

    fn pointer_move(&mut self, x: f64, y: f64) -> Result<(), String> {
        self.emulate(DeviceCapability::PointerAbsolute, |device| {
            if let Some(pointer) = device.interface::<ei::PointerAbsolute>() {
                pointer.motion_absolute(x as f32, y as f32);
            }
        })
    }

    fn button(&mut self, code: u32, down: bool) -> Result<(), String> {
        // Mutter's pointer device carries the buttons; other servers may use a separate device
        let capability = DeviceCapability::Button;
        self.emulate(capability, |device| {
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

    fn key(&mut self, code: u32, down: bool) -> Result<(), String> {
        self.emulate(DeviceCapability::Keyboard, |device| {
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
}

fn now_us() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros() as u64)
        .unwrap_or(0)
}
