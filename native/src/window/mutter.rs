//! Mutter: gnome-shell has no window API for other clients, so a GNOME Shell extension of the driver serves one on
//! the session bus. It has to be installed before the shell starts; see docs/guides/windows.md.

use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::json;
use zbus::blocking::connection::Builder as BusBuilder;
use zbus::blocking::{Connection, Proxy as BusProxy};

use super::{wait_until_applied, Backend, Change, Window, WindowError, SETTLING};

const BUS_NAME: &str = "io.appium.LinuxDriver.Windows";
const OBJECT_PATH: &str = "/io/appium/LinuxDriver/Windows";
const INTERFACE: &str = "io.appium.LinuxDriver.Windows";
/// How long a call to the extension may take
const TIMEOUT: Duration = Duration::from_secs(3);
/// How often a window that follows a change is looked at; the extension has no signal for it
const POLL: Duration = Duration::from_millis(25);
/// How long the frame of a window that was maximized or made full screen must stay as it is: Mutter sets the state at
/// once and the frame follows when the client has drawn at the new size
const FRAME_QUIET: Duration = Duration::from_millis(150);

/// What `Update` answers with
#[derive(Deserialize)]
struct Answer {
    window: Option<Window>,
    gone: Option<bool>,
}

struct Mutter {
    bus: Connection,
}

/// Connects to the extension of a running gnome-shell
pub fn connect() -> Result<Box<dyn Backend>, String> {
    let bus = BusBuilder::session()
        .and_then(|builder| builder.method_timeout(TIMEOUT).build())
        .map_err(|e| format!("cannot connect to the session bus: {e}"))?;
    let running: bool = BusProxy::new(
        &bus,
        "org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus",
    )
    .and_then(|dbus| dbus.call("NameHasOwner", &(BUS_NAME,)))
    .map_err(|e| format!("cannot ask the session bus: {e}"))?;
    if !running {
        return Err(
            "the windows extension of the driver is not enabled in GNOME Shell (it must be installed before the \
             shell starts)"
                .into(),
        );
    }
    Ok(Box::new(Mutter { bus }))
}

impl Backend for Mutter {
    fn name(&self) -> &'static str {
        "mutter"
    }

    fn list(&mut self, pid: Option<u32>) -> Result<Vec<Window>, WindowError> {
        let body: String = self.call("List", &())?;
        let windows: Vec<Window> = serde_json::from_str(&body).map_err(|e| {
            eprintln!("cannot read the answer of the GNOME Shell extension: {e}");
            WindowError::Failed(
                "the GNOME Shell extension answered with something that is not a window list"
                    .into(),
            )
        })?;
        Ok(windows
            .into_iter()
            .filter(|w| pid.is_none_or(|pid| w.pid == i64::from(pid)))
            .collect())
    }

    fn update(&mut self, change: &Change) -> Result<Window, WindowError> {
        let body: String = self.call("Update", &(json!(change).to_string(),))?;
        let answer: Answer = serde_json::from_str(&body).map_err(|e| {
            eprintln!("cannot read the answer of the GNOME Shell extension: {e}");
            WindowError::Failed(
                "the GNOME Shell extension answered with something that is not a window answer"
                    .into(),
            )
        })?;
        let not_found = || WindowError::NotFound(format!("window {} no longer exists", change.id));
        if answer.gone == Some(true) {
            return Err(not_found());
        }
        let first = answer.window.ok_or_else(|| {
            WindowError::Failed("the GNOME Shell extension did not return the window".into())
        })?;
        let applied = wait_until_applied(change, first, &SETTLING, |timeout| {
            thread::sleep(timeout.min(POLL));
            let window = self.list(None)?.into_iter().find(|w| w.id == change.id);
            window.map(Some).ok_or_else(not_found)
        })?;
        if change.maximized == Some(true) || change.fullscreen == Some(true) {
            return self.wait_for_frame(applied);
        }
        Ok(applied)
    }
}

impl Mutter {
    /// Follows the window until its frame has not changed for `FRAME_QUIET`, at most for the settling limit
    fn wait_for_frame(&mut self, mut window: Window) -> Result<Window, WindowError> {
        let started = Instant::now();
        let mut stable_since = Instant::now();
        while stable_since.elapsed() < FRAME_QUIET && started.elapsed() < SETTLING.limit {
            thread::sleep(POLL);
            let next = self
                .list(None)?
                .into_iter()
                .find(|w| w.id == window.id)
                .ok_or_else(|| {
                    WindowError::NotFound(format!("window {} no longer exists", window.id))
                })?;
            if next.frame != window.frame {
                stable_since = Instant::now();
            }
            window = next;
        }
        Ok(window)
    }

    fn call<B, R>(&self, method: &str, body: &B) -> Result<R, WindowError>
    where
        B: serde::Serialize + zbus::zvariant::DynamicType,
        R: for<'de> zbus::zvariant::DynamicDeserialize<'de>,
    {
        BusProxy::new(&self.bus, BUS_NAME, OBJECT_PATH, INTERFACE)
            .and_then(|extension| extension.call(method, body))
            .map_err(|e| WindowError::Failed(format!("the GNOME Shell extension failed: {e}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What `List` of `shell-extension/extension.js` answers for a window
    const LISTED: &str = r#"[{"id":"1703485190","pid":3036,"title":"Calculator","resourceClass":"org.gnome.Calculator",
        "desktopFile":"org.gnome.Calculator.desktop","frame":{"x":460,"y":108,"width":360,"height":616},
        "client":{"x":460,"y":108,"width":360,"height":616},"popup":false,"minimized":false,"fullscreen":false,
        "maximized":false}]"#;

    #[test]
    fn reads_the_windows_that_the_extension_lists() {
        let windows: Vec<Window> = serde_json::from_str(LISTED).unwrap();
        assert_eq!(windows[0].id, "1703485190");
        assert_eq!(windows[0].pid, 3036);
        assert_eq!(windows[0].frame.x, 460);
        assert!(!windows[0].popup);
    }

    #[test]
    fn reads_the_answers_of_an_update() {
        let window = format!(r#"{{"window":{}}}"#, &LISTED[1..LISTED.len() - 1]);
        let answer: Answer = serde_json::from_str(&window).unwrap();
        assert_eq!(answer.window.unwrap().title, "Calculator");
        let gone: Answer = serde_json::from_str(r#"{"gone":true}"#).unwrap();
        assert_eq!(gone.gone, Some(true));
        assert!(gone.window.is_none());
    }
}
