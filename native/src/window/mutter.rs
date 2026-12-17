//! Mutter: gnome-shell has no window API for other clients, so a GNOME Shell extension of the driver serves one on
//! the session bus. It has to be installed before the shell starts; see docs/guides/windows.md.

use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::json;
use zbus::blocking::{Connection, Proxy as BusProxy};

use super::{
    connect_to_service, is_applied, wait_until_applied, Backend, Change, Settling, Window,
    WindowError, SETTLING,
};

const BUS_NAME: &str = "io.appium.LinuxDriver.Windows";
const OBJECT_PATH: &str = "/io/appium/LinuxDriver/Windows";
const INTERFACE: &str = "io.appium.LinuxDriver.Windows";
/// The service of the shell itself, which the extension runs in
const SHELL: &str = "org.gnome.Shell";
/// How often a window that follows a change is looked at; the extension has no signal for it
const POLL: Duration = Duration::from_millis(25);
/// How long the frame of a window must stay as it is after its state changed: Mutter sets the state at once, and the
/// frame follows when the client has drawn at the new size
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
    let Some((bus, owner)) = connect_to_service(BUS_NAME)? else {
        return Err(
            "the windows extension of the driver (GNOME Shell 50) is not enabled in GNOME Shell; it must be \
             installed before the shell starts"
                .into(),
        );
    };
    // The window rects decide where the pointer goes, so only the shell is trusted to answer
    let shell = connect_to_service(SHELL)?.map(|(_, shell_owner)| shell_owner);
    if shell.as_deref() != Some(owner.as_str()) {
        return Err(format!("{BUS_NAME} is not owned by GNOME Shell"));
    }
    Ok(Box::new(Mutter { bus }))
}

impl Backend for Mutter {
    fn name(&self) -> &'static str {
        "mutter"
    }

    fn list(&mut self, pid: Option<u32>) -> Result<Vec<Window>, WindowError> {
        let body: String = self.call("List", &())?;
        let windows: Vec<Window> = read(&body)?;
        Ok(windows
            .into_iter()
            .filter(|w| pid.is_none_or(|pid| w.pid == i64::from(pid)))
            .collect())
    }

    fn update(&mut self, change: &Change) -> Result<Window, WindowError> {
        let before = self.get(&change.id)?;
        let steps = plan(change, &before);
        // The steps and the waits for the client share one budget
        let deadline = Instant::now() + SETTLING.limit;
        let mut window = before;
        for (step, wait_for_frame) in steps {
            window = self.apply(&step, wait_for_frame, deadline)?;
        }
        Ok(window)
    }
}

/// The steps that a change takes, each with whether the frame is awaited after it. A change of the state and of the
/// geometry is two steps, because the frame that the geometry builds on is the one that the state leaves, which the
/// client reaches later than the state flag. A change that the window already shows takes no step.
fn plan(change: &Change, before: &Window) -> Vec<(Change, bool)> {
    if is_applied(change, before) {
        return Vec::new();
    }
    let flips = change.maximized.is_some_and(|m| m != before.maximized)
        || change.minimized.is_some_and(|m| m != before.minimized)
        || change.fullscreen.is_some_and(|f| f != before.fullscreen);
    let moves = change.x.is_some()
        || change.y.is_some()
        || change.width.is_some()
        || change.height.is_some();
    if flips && moves {
        let states = Change {
            id: change.id.clone(),
            maximized: change.maximized,
            minimized: change.minimized,
            fullscreen: change.fullscreen,
            ..Change::default()
        };
        let geometry = Change {
            id: change.id.clone(),
            x: change.x,
            y: change.y,
            width: change.width,
            height: change.height,
            ..Change::default()
        };
        return vec![(states, true), (geometry, false)];
    }
    vec![(change.clone(), flips)]
}

impl Mutter {
    /// Sends the change and follows the window until it shows it, within the deadline
    fn apply(
        &self,
        change: &Change,
        wait_for_frame: bool,
        deadline: Instant,
    ) -> Result<Window, WindowError> {
        let body: String = self.call("Update", &(json!(change).to_string(),))?;
        let answer: Answer = read(&body)?;
        if answer.gone == Some(true) {
            return Err(not_found(&change.id));
        }
        let first = answer.window.ok_or_else(|| {
            WindowError::Failed("the GNOME Shell extension did not return the window".into())
        })?;
        let settling = Settling {
            limit: deadline.saturating_duration_since(Instant::now()),
            ..SETTLING
        };
        let applied = wait_until_applied(change, first, &settling, |timeout| {
            thread::sleep(timeout.min(POLL));
            self.get(&change.id).map(Some)
        })?;
        if wait_for_frame {
            return self.wait_for_frame(applied, deadline);
        }
        Ok(applied)
    }

    /// Follows the window until its frame has not changed for `FRAME_QUIET`, at most until the deadline
    fn wait_for_frame(&self, mut window: Window, deadline: Instant) -> Result<Window, WindowError> {
        let mut stable_since = Instant::now();
        while stable_since.elapsed() < FRAME_QUIET && Instant::now() < deadline {
            thread::sleep(POLL);
            let next = self.get(&window.id)?;
            if next.frame != window.frame {
                stable_since = Instant::now();
            }
            window = next;
        }
        Ok(window)
    }

    /// Reads one window, which is much less for the shell to describe than the list of all
    fn get(&self, id: &str) -> Result<Window, WindowError> {
        let body: String = self.call("Get", &(id,))?;
        read::<Option<Window>>(&body)?.ok_or_else(|| not_found(id))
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

fn not_found(id: &str) -> WindowError {
    WindowError::NotFound(format!("window {id} no longer exists"))
}

/// Reads an answer of the extension; the body can hold window titles, so it is not put in the error
fn read<T: for<'de> Deserialize<'de>>(body: &str) -> Result<T, WindowError> {
    serde_json::from_str(body).map_err(|e| {
        eprintln!("cannot read the answer of the GNOME Shell extension: {e}");
        WindowError::Failed("the GNOME Shell extension answered with something unexpected".into())
    })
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

    fn shown(maximized: bool) -> Window {
        let mut window: Window = serde_json::from_str::<Vec<Window>>(LISTED)
            .unwrap()
            .remove(0);
        window.maximized = maximized;
        window
    }

    fn change(f: impl FnOnce(&mut Change)) -> Change {
        let mut change = Change {
            id: "1703485190".into(),
            ..Change::default()
        };
        f(&mut change);
        change
    }

    #[test]
    fn takes_no_step_for_a_change_that_is_shown() {
        let same = change(|c| {
            c.maximized = Some(false);
            c.x = Some(460);
        });
        assert!(plan(&same, &shown(false)).is_empty());
    }

    #[test]
    fn takes_one_step_for_a_move_and_waits_for_the_frame_after_a_state_only() {
        let moved = change(|c| c.x = Some(10));
        let steps = plan(&moved, &shown(false));
        assert_eq!(steps, vec![(moved, false)]);
        let maximize = change(|c| c.maximized = Some(true));
        let steps = plan(&maximize, &shown(false));
        assert_eq!(steps, vec![(maximize, true)]);
    }

    #[test]
    fn leaves_the_state_and_waits_for_the_frame_before_it_moves() {
        let both = change(|c| {
            c.maximized = Some(false);
            c.x = Some(50);
            c.y = Some(50);
        });
        let steps = plan(&both, &shown(true));
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].0.maximized, Some(false));
        assert_eq!(steps[0].0.x, None);
        assert!(steps[0].1);
        assert_eq!((steps[1].0.x, steps[1].0.y), (Some(50), Some(50)));
        assert_eq!(steps[1].0.maximized, None);
        assert!(!steps[1].1);
    }
}
