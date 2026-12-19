//! What the compositor channels (`window`, `capture`) share: the geometry type, the connection to the session bus and to
//! the services on it, and the lazy connection to a backend with a pause after a failure.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// A position and size in logical pixels of the compositor space
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// How long a failed connection is not tried again
pub const RETRY_AFTER: Duration = Duration::from_secs(5);

/// A backend that is connected on first use, and again after it was dropped
pub struct Lazy<B: ?Sized> {
    backend: Option<Box<B>>,
    connect: Box<dyn Fn() -> Result<Box<B>, String>>,
    failure: Option<(Instant, String)>,
    retry_after: Duration,
}

impl<B: ?Sized> Lazy<B> {
    pub fn new(connect: Box<dyn Fn() -> Result<Box<B>, String>>, retry_after: Duration) -> Self {
        Self {
            backend: None,
            connect,
            failure: None,
            retry_after,
        }
    }

    /// @returns The backend, connected if it is not; the reason if there is none. A connection that failed is not tried
    /// again before the pause is over, since it is not worth a script (and a scan) per request.
    pub fn get(&mut self) -> Result<&mut B, String> {
        if self.backend.is_none() {
            if let Some((at, message)) = &self.failure {
                if at.elapsed() < self.retry_after {
                    return Err(message.clone());
                }
            }
            match (self.connect)() {
                Ok(backend) => {
                    self.failure = None;
                    self.backend = Some(backend);
                }
                Err(message) => {
                    self.failure = Some((Instant::now(), message.clone()));
                    return Err(message);
                }
            }
        }
        Ok(self.backend.as_mut().expect("connected above"))
    }

    /// Drops the backend, which may be the cause of a failure (KWin restarted, the bus went away), so that a call after
    /// the pause connects again
    pub fn lose(&mut self, message: String) {
        self.failure = Some((Instant::now(), message));
        self.backend = None;
    }
}

#[cfg(target_os = "linux")]
pub use linux::*;

#[cfg(target_os = "linux")]
mod linux {
    use std::os::fd::BorrowedFd;
    use std::time::{Duration, Instant};

    use wayland_client::backend::WaylandError;
    use wayland_client::protocol::wl_callback::WlCallback;
    use wayland_client::{Connection as WaylandConnection, Dispatch, EventQueue};
    use zbus::blocking::connection::Builder;
    use zbus::blocking::{Connection, Proxy};

    const KWIN: &str = "org.kde.KWin";
    /// The service of the shell itself, which the extension runs in
    const SHELL: &str = "org.gnome.Shell";
    const EXTENSION: &str = "io.appium.LinuxDriver.Windows";
    pub const EXTENSION_PATH: &str = "/io/appium/LinuxDriver/Windows";
    pub const EXTENSION_INTERFACE: &str = "io.appium.LinuxDriver.Windows";

    /// Waits until the socket has data; false if the time is up
    pub fn wait_readable(fd: BorrowedFd<'_>, timeout: Duration) -> Result<bool, String> {
        wait_for(fd, rustix::event::PollFlags::IN, timeout)
    }

    /// Waits until the socket accepts data; false if the time is up
    pub fn wait_writable(fd: BorrowedFd<'_>, timeout: Duration) -> Result<bool, String> {
        wait_for(fd, rustix::event::PollFlags::OUT, timeout)
    }

    fn wait_for(
        fd: BorrowedFd<'_>,
        events: rustix::event::PollFlags,
        timeout: Duration,
    ) -> Result<bool, String> {
        use rustix::event::{poll, PollFd, Timespec};
        let mut fds = [PollFd::new(&fd, events)];
        let timeout = Timespec {
            tv_sec: timeout.as_secs() as _,
            tv_nsec: timeout.subsec_nanos() as _,
        };
        loop {
            match poll(&mut fds, Some(&timeout)) {
                Ok(ready) => return Ok(ready > 0),
                Err(rustix::io::Errno::INTR) => continue,
                Err(e) => return Err(e.to_string()),
            }
        }
    }

    /// The state of a Wayland client that can tell when a `wl_display.sync` has been answered; its `Dispatch` for
    /// `WlCallback` sets the flag on the `done` event
    pub trait Synced {
        fn set_synced(&mut self, synced: bool);
        fn is_synced(&self) -> bool;
    }

    /// Waits until the compositor has handled all requests, which also reports a broken or hung connection
    pub fn roundtrip<S: Synced + Dispatch<WlCallback, ()> + 'static>(
        connection: &WaylandConnection,
        queue: &mut EventQueue<S>,
        state: &mut S,
        timeout: Duration,
    ) -> Result<(), String> {
        let failed = |e: &dyn std::fmt::Display| format!("the Wayland connection failed: {e}");
        let deadline = Instant::now() + timeout;
        state.set_synced(false);
        connection.display().sync(&queue.handle(), ());
        loop {
            queue.dispatch_pending(state).map_err(|e| failed(&e))?;
            if state.is_synced() {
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

    /// Connects to the session bus and looks for the owner of a service
    ///
    /// @param timeout - How long one call on the connection may take. A request of a backend makes calls one after
    ///   the other, and has to end well within the 30 s that the driver allows.
    /// @returns The connection and the unique name of the owner, or `None` if nobody owns the name
    pub fn connect_to_service(
        name: &str,
        timeout: Duration,
    ) -> Result<Option<(Connection, String)>, String> {
        let bus: Connection = Builder::session()
            .and_then(|builder| builder.method_timeout(timeout).build())
            .map_err(|e| format!("cannot connect to the session bus: {e}"))?;
        let ask = |e: zbus::Error| format!("cannot ask the session bus: {e}");
        let owner = {
            let dbus = bus_proxy(&bus).map_err(ask)?;
            let running: bool = dbus.call("NameHasOwner", &(name,)).map_err(ask)?;
            if !running {
                return Ok(None);
            }
            dbus.call::<_, _, String>("GetNameOwner", &(name,))
                .map_err(ask)?
        };
        Ok(Some((bus, owner)))
    }

    /// Connects to KWin and checks that the owner of the name is a KWin process by its name. That catches another
    /// program that owns the name by accident (a session that is not KDE); it is no defence against a program of the
    /// same user that sets its own name, which can do much worse anyway.
    ///
    /// @returns The connection and the unique name of KWin
    pub fn connect_to_kwin(timeout: Duration) -> Result<(Connection, String), String> {
        let Some((bus, owner)) = connect_to_service(KWIN, timeout)? else {
            return Err("KWin is not running".into());
        };
        let ask = |e: zbus::Error| format!("cannot ask the session bus: {e}");
        let pid: u32 = bus_proxy(&bus)
            .and_then(|dbus| dbus.call("GetConnectionUnixProcessID", &(owner.as_str(),)))
            .map_err(ask)?;
        let comm = std::fs::read_to_string(format!("/proc/{pid}/comm"))
            .map_err(|e| format!("cannot tell which program owns {KWIN}: {e}"))?;
        if is_kwin(comm.trim()) {
            Ok((bus, owner))
        } else {
            Err(format!("{KWIN} is owned by '{}', not by KWin", comm.trim()))
        }
    }

    /// Finds the extension of the driver in GNOME Shell and checks that the shell owns it
    ///
    /// @returns The connection and the unique name of the shell. Calls go to that name, not to the well-known one,
    ///   which another client could take if the extension does not hold it.
    pub fn connect_to_extension(timeout: Duration) -> Result<(Connection, String), String> {
        let Some((bus, owner)) = connect_to_service(EXTENSION, timeout)? else {
            return Err(
                "the extension of the driver (GNOME Shell 50) is not enabled in GNOME Shell; it must be installed \
                 (`appium driver run linux configure-gnome-session`, where `-- --keep-settings` leaves hot corners and \
                 animations alone) before the shell starts, so log in again, or in a headless session start the shell \
                 afterwards. If it is installed, the shell may not list its \
                 version, or user extensions may be disabled (`disable-user-extensions`)"
                    .into(),
            );
        };
        // The answers decide where the pointer goes and what is read from the screen, so only the shell is trusted
        let shell = connect_to_service(SHELL, timeout)?.map(|(_, shell_owner)| shell_owner);
        if shell.as_deref() != Some(owner.as_str()) {
            return Err(format!("{EXTENSION} is not owned by GNOME Shell"));
        }
        Ok((bus, owner))
    }

    fn bus_proxy(bus: &Connection) -> zbus::Result<Proxy<'_>> {
        Proxy::new(
            bus,
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
        )
    }

    /// Whether the name of a process (`/proc/<pid>/comm`, cut to 15 characters) is KWin's, or of a wrapper that starts
    /// it, such as `kwin_wayland_wrapper` or the `.kwin_wayland-wrapped` of Nix
    fn is_kwin(comm: &str) -> bool {
        comm.contains("kwin_wayland") || comm.contains("kwin_x11")
    }

    /// How a failed call on the bus is to be taken
    #[derive(Debug, PartialEq)]
    pub enum Fault {
        /// The peer is gone or the connection is broken: a call to the same name will not work again
        Lost,
        /// The peer did not answer in time, and may be fine
        TimedOut,
        /// The peer answered with an error of its own
        Refused,
    }

    /// Tells a lost peer from one that refused or was slow. The bus answers for a name that has no owner (anymore) with
    /// an error reply, which is a `MethodError` like the ones of the peer.
    pub fn classify(e: &zbus::Error) -> Fault {
        match e {
            zbus::Error::MethodError(name, ..) => classify_name(name.as_str()),
            zbus::Error::InputOutput(io) if io.kind() == std::io::ErrorKind::TimedOut => {
                Fault::TimedOut
            }
            _ => Fault::Lost,
        }
    }

    fn classify_name(name: &str) -> Fault {
        const LOST: [&str; 4] = [
            "NameHasNoOwner",
            "ServiceUnknown",
            "NoReply",
            "Disconnected",
        ];
        match name.strip_prefix("org.freedesktop.DBus.Error.") {
            Some(error) if LOST.contains(&error) => Fault::Lost,
            _ => Fault::Refused,
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn knows_the_processes_of_kwin() {
            assert!(is_kwin("kwin_wayland"));
            assert!(is_kwin("kwin_wayland_wr"));
            assert!(is_kwin(".kwin_wayland-w"));
            assert!(is_kwin("kwin_x11"));
            assert!(!is_kwin("python3"));
            assert!(!is_kwin("kwin"));
        }

        #[test]
        fn tells_a_lost_peer_from_a_refusal_and_a_slow_peer() {
            for lost in [
                "NameHasNoOwner",
                "ServiceUnknown",
                "NoReply",
                "Disconnected",
            ] {
                assert_eq!(
                    classify_name(&format!("org.freedesktop.DBus.Error.{lost}")),
                    Fault::Lost
                );
            }
            assert_eq!(
                classify_name("org.freedesktop.DBus.Error.InvalidArgs"),
                Fault::Refused
            );
            assert_eq!(
                classify_name("org.kde.KWin.ScreenShot2.Error.Cancelled"),
                Fault::Refused
            );
            let slow = zbus::Error::InputOutput(std::sync::Arc::new(std::io::Error::from(
                std::io::ErrorKind::TimedOut,
            )));
            assert_eq!(classify(&slow), Fault::TimedOut);
            let broken = zbus::Error::InputOutput(std::sync::Arc::new(std::io::Error::from(
                std::io::ErrorKind::BrokenPipe,
            )));
            assert_eq!(classify(&broken), Fault::Lost);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::rc::Rc;

    fn lazy(connects: &Rc<Cell<u32>>, fail: bool, retry_after: Duration) -> Lazy<u32> {
        let connects = connects.clone();
        Lazy::new(
            Box::new(move || {
                connects.set(connects.get() + 1);
                if fail {
                    Err("nothing here".into())
                } else {
                    Ok(Box::new(7))
                }
            }),
            retry_after,
        )
    }

    #[test]
    fn connects_once_and_keeps_the_backend() {
        let connects = Rc::new(Cell::new(0));
        let mut lazy = lazy(&connects, false, Duration::ZERO);
        assert_eq!(*lazy.get().unwrap(), 7);
        assert_eq!(*lazy.get().unwrap(), 7);
        assert_eq!(connects.get(), 1);
    }

    #[test]
    fn connects_again_after_the_pause_when_the_backend_was_lost() {
        let connects = Rc::new(Cell::new(0));
        let mut lazy = lazy(&connects, false, Duration::ZERO);
        lazy.get().unwrap();
        lazy.lose("gone".into());
        assert_eq!(*lazy.get().unwrap(), 7);
        assert_eq!(connects.get(), 2);
    }

    #[test]
    fn answers_with_the_reason_during_the_pause_without_connecting() {
        let connects = Rc::new(Cell::new(0));
        let mut lazy = lazy(&connects, false, Duration::from_secs(60));
        lazy.get().unwrap();
        lazy.lose("gone".into());
        assert_eq!(lazy.get().unwrap_err(), "gone");
        assert_eq!(connects.get(), 1);
        let mut failing = self::lazy(&connects, true, Duration::from_secs(60));
        assert_eq!(failing.get().unwrap_err(), "nothing here");
        assert_eq!(failing.get().unwrap_err(), "nothing here");
        assert_eq!(connects.get(), 2);
    }
}
