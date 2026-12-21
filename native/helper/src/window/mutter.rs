//! Mutter: gnome-shell has no window API for other clients, so a GNOME Shell extension of the driver serves one on
//! the session bus. It has to be installed before the shell starts; see docs/guides/compositor-setup.md.

use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::json;
use zbus::blocking::{Connection, Proxy as BusProxy};

use super::{
    is_applied, wait_until_applied, Backend, Change, Rect, Settling, Window, WindowError,
    BUS_TIMEOUT, CLOSE_LIMIT, SETTLING,
};
use crate::compositor::{connect_to_extension, EXTENSION_INTERFACE, EXTENSION_PATH};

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
    /// The unique name of the shell that served the extension when it was found: calls go to it, not to the
    /// well-known name, which another client could take if the extension does not hold it
    owner: String,
}

/// Connects to the extension of a running gnome-shell
pub(super) fn connect() -> Result<Box<dyn Backend>, String> {
    let (bus, owner) = connect_to_extension(BUS_TIMEOUT)?;
    Ok(Box::new(Mutter { bus, owner }))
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
            window = self.apply(&step, wait_for_frame.then_some(window.frame), deadline)?;
        }
        Ok(window)
    }

    fn close(&mut self, id: &str) -> Result<bool, WindowError> {
        let body: String = self.call("Close", &(id,))?;
        if read::<Answer>(&body)?.gone == Some(true) {
            return Err(not_found(id));
        }
        let deadline = Instant::now() + CLOSE_LIMIT;
        loop {
            let body: String = self.call("Get", &(id,))?;
            if read::<Option<Window>>(&body)?.is_none() {
                return Ok(true);
            }
            if Instant::now() >= deadline {
                return Ok(false);
            }
            thread::sleep(POLL);
        }
    }
}

/// The steps that a change takes, each with whether the frame is awaited after it. A change of the state and of the
/// geometry is two steps, because the frame that the geometry builds on is the one that the state leaves, which the
/// client reaches later than the state flag. Only maximized and full screen change the frame. A minimize comes last,
/// like in the extension and the KWin script, so that the move does not meet a minimized window. A change that the
/// window already shows takes no step. An activation goes with the geometry, after the states.
fn plan(change: &Change, before: &Window) -> Vec<(Change, bool)> {
    if is_applied(change, before) {
        return Vec::new();
    }
    let reframes = change.maximized.is_some_and(|m| m != before.maximized)
        || change.fullscreen.is_some_and(|f| f != before.fullscreen);
    let flips = reframes || change.minimized.is_some_and(|m| m != before.minimized);
    let moves = change.x.is_some()
        || change.y.is_some()
        || change.width.is_some()
        || change.height.is_some();
    if !(flips && moves) {
        return vec![(change.clone(), reframes)];
    }
    let states = Change {
        id: change.id.clone(),
        maximized: change.maximized,
        minimized: change.minimized.filter(|minimized| !minimized),
        fullscreen: change.fullscreen,
        ..Change::default()
    };
    let geometry = Change {
        id: change.id.clone(),
        x: change.x,
        y: change.y,
        width: change.width,
        height: change.height,
        minimized: change.minimized.filter(|minimized| *minimized),
        activate: change.activate,
        ..Change::default()
    };
    let mut steps = Vec::new();
    if states.maximized.is_some() || states.minimized.is_some() || states.fullscreen.is_some() {
        steps.push((states, reframes));
    }
    steps.push((geometry, false));
    steps
}

impl Mutter {
    /// Sends the change and follows the window until it shows it, within the deadline. With the frame that the
    /// window had before, it then also waits for the frame to follow the new state.
    fn apply(
        &self,
        change: &Change,
        frame_before: Option<Rect>,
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
        match frame_before {
            Some(frame) => self.wait_for_frame(applied, frame, deadline),
            None => Ok(applied),
        }
    }

    /// Follows the window until its frame has changed and then not for `FRAME_QUIET`. A frame that does not change
    /// at all is taken as the client's answer after `SETTLING.idle`, as in `wait_until_applied`: a client that has not
    /// answered yet looks the same as one that has settled.
    fn wait_for_frame(
        &self,
        mut window: Window,
        frame_before: Rect,
        deadline: Instant,
    ) -> Result<Window, WindowError> {
        let started = Instant::now();
        let mut stable_since = started;
        let mut changed = window.frame != frame_before;
        while Instant::now() < deadline {
            let done = if changed {
                stable_since.elapsed() >= FRAME_QUIET
            } else {
                started.elapsed() >= SETTLING.idle
            };
            if done {
                break;
            }
            thread::sleep(POLL);
            let next = self.get(&window.id)?;
            if next.frame != window.frame {
                stable_since = Instant::now();
            }
            changed |= next.frame != frame_before;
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
        BusProxy::new(
            &self.bus,
            self.owner.as_str(),
            EXTENSION_PATH,
            EXTENSION_INTERFACE,
        )
        .and_then(|extension| extension.call(method, body))
        .map_err(|e| match e {
            // The shell loads the extension at login, so it may be older than the helper
            zbus::Error::MethodError(name, ..)
                if name.as_str() == "org.freedesktop.DBus.Error.UnknownMethod" =>
            {
                WindowError::MethodNotFound(format!(
                    "the loaded GNOME Shell extension has no {method}: update it, then log out and in"
                ))
            }
            e => WindowError::Failed(format!("the GNOME Shell extension failed: {e}")),
        })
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
        "maximized":false,"active":true}]"#;

    #[test]
    fn reads_the_windows_that_the_extension_lists() {
        let windows: Vec<Window> = serde_json::from_str(LISTED).unwrap();
        assert_eq!(windows[0].id, "1703485190");
        assert_eq!(windows[0].pid, 3036);
        assert_eq!(windows[0].frame.x, 460);
        assert!(!windows[0].popup);
        assert_eq!(windows[0].active, Some(true));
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

    fn build_window(maximized: bool) -> Window {
        let mut window: Window = serde_json::from_str::<Vec<Window>>(LISTED)
            .unwrap()
            .remove(0);
        window.maximized = maximized;
        window
    }

    fn build_change(f: impl FnOnce(&mut Change)) -> Change {
        let mut change = Change {
            id: "1703485190".into(),
            ..Change::default()
        };
        f(&mut change);
        change
    }

    #[test]
    fn takes_no_step_for_a_change_that_is_shown() {
        let same = build_change(|c| {
            c.maximized = Some(false);
            c.x = Some(460);
        });
        assert!(plan(&same, &build_window(false)).is_empty());
    }

    #[test]
    fn takes_one_step_for_a_move_and_waits_for_the_frame_after_a_state_only() {
        let moved = build_change(|c| c.x = Some(10));
        let steps = plan(&moved, &build_window(false));
        assert_eq!(steps, vec![(moved, false)]);
        let maximize = build_change(|c| c.maximized = Some(true));
        let steps = plan(&maximize, &build_window(false));
        assert_eq!(steps, vec![(maximize, true)]);
    }

    #[test]
    fn leaves_the_state_and_waits_for_the_frame_before_it_moves() {
        let both = build_change(|c| {
            c.maximized = Some(false);
            c.x = Some(50);
            c.y = Some(50);
        });
        let steps = plan(&both, &build_window(true));
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].0.maximized, Some(false));
        assert_eq!(steps[0].0.x, None);
        assert!(steps[0].1);
        assert_eq!((steps[1].0.x, steps[1].0.y), (Some(50), Some(50)));
        assert_eq!(steps[1].0.maximized, None);
        assert!(!steps[1].1);
    }

    #[test]
    fn does_not_wait_for_a_frame_that_a_minimize_leaves_alone() {
        let minimize = build_change(|c| c.minimized = Some(true));
        assert_eq!(
            plan(&minimize, &build_window(false)),
            vec![(minimize, false)]
        );
    }

    #[test]
    fn minimizes_after_the_move() {
        let both = build_change(|c| {
            c.minimized = Some(true);
            c.x = Some(5);
        });
        let steps = plan(&both, &build_window(false));
        assert_eq!(steps.len(), 1);
        assert_eq!((steps[0].0.x, steps[0].0.minimized), (Some(5), Some(true)));
    }

    #[test]
    fn brings_the_window_back_before_it_moves() {
        let mut minimized = build_window(false);
        minimized.minimized = true;
        let both = build_change(|c| {
            c.minimized = Some(false);
            c.x = Some(5);
        });
        let steps = plan(&both, &minimized);
        assert_eq!(steps.len(), 2);
        assert_eq!((steps[0].0.minimized, steps[0].1), (Some(false), false));
        assert_eq!(steps[1].0.x, Some(5));
    }

    #[test]
    fn activates_after_the_state_and_the_move() {
        let mut minimized = build_window(true);
        minimized.active = Some(false);
        let all = build_change(|c| {
            c.maximized = Some(false);
            c.x = Some(5);
            c.activate = Some(true);
        });
        let steps = plan(&all, &minimized);
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].0.activate, None);
        assert_eq!(steps[1].0.activate, Some(true));
    }

    #[test]
    fn takes_one_step_to_activate_and_none_for_the_active_window() {
        let activate = build_change(|c| c.activate = Some(true));
        let mut inactive = build_window(false);
        inactive.active = Some(false);
        assert_eq!(plan(&activate, &inactive), vec![(activate.clone(), false)]);
        assert!(plan(&activate, &build_window(false)).is_empty());
    }
}
