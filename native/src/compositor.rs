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
    use std::time::Duration;

    use zbus::blocking::connection::Builder;
    use zbus::blocking::{Connection, Proxy};

    const KWIN: &str = "org.kde.KWin";
    /// The service of the shell itself, which the extension runs in
    const SHELL: &str = "org.gnome.Shell";
    const EXTENSION: &str = "io.appium.LinuxDriver.Windows";
    pub const EXTENSION_PATH: &str = "/io/appium/LinuxDriver/Windows";
    pub const EXTENSION_INTERFACE: &str = "io.appium.LinuxDriver.Windows";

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

    /// Connects to KWin and checks that the owner of the name is one: the answers decide where the pointer goes and
    /// what is read from the screen, and any program on the bus can own the name if KWin does not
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
                "the extension of the driver (GNOME Shell 50) is not enabled in GNOME Shell; it must be \
                 installed before the shell starts"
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

    /// Whether the name of a process (`/proc/<pid>/comm`) is KWin's, or the wrapper that starts it
    fn is_kwin(comm: &str) -> bool {
        comm.starts_with("kwin_wayland") || comm.starts_with("kwin_x11")
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn knows_the_processes_of_kwin() {
            assert!(is_kwin("kwin_wayland"));
            assert!(is_kwin("kwin_wayland_wr"));
            assert!(is_kwin("kwin_x11"));
            assert!(!is_kwin("python3"));
            assert!(!is_kwin("kwin"));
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
