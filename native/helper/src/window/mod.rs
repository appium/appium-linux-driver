//! Window geometry: reads and changes the position, size and state of the windows through the compositor.
//! Wayland gives clients no such API, so each compositor has its own channel: KWin scripting, and for Mutter an
//! extension of GNOME Shell that the driver ships.

#[cfg(target_os = "linux")]
mod kwin;
#[cfg(target_os = "linux")]
mod mutter;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

use crate::compositor::{Lazy, RETRY_AFTER};

/// How long one call to a service on the session bus may take. A request of a backend makes several calls, and has to
/// end well within the 30 s that the driver allows.
#[cfg(target_os = "linux")]
const BUS_TIMEOUT: Duration = Duration::from_secs(3);

pub use crate::compositor::Rect;

/// A top-level window as the compositor sees it
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    /// Stable for the life of the window
    pub id: String,
    pub pid: i64,
    pub title: String,
    pub resource_class: String,
    pub desktop_file: String,
    /// The window with its decorations; what `window.update` sets
    pub frame: Rect,
    /// The content area, which has the origin that AT-SPI coordinates are relative to
    pub client: Rect,
    /// A menu, tooltip or other transient surface
    pub popup: bool,
    pub minimized: bool,
    pub fullscreen: bool,
    pub maximized: bool,
    /// Whether the window has the keyboard focus in the compositor. `None` if it is not known: a GNOME Shell extension
    /// that is older than the helper and still loaded (the shell loads it at login) does not say
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
}

/// What `window.update` changes; a field that is `None` stays as it is
#[derive(Deserialize, Serialize, Default, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Change {
    pub id: String,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub maximized: Option<bool>,
    pub minimized: Option<bool>,
    pub fullscreen: Option<bool>,
    /// Brings the window back if it is minimized and gives it the focus; only `true` is valid
    pub activate: Option<bool>,
}

/// What `window.close` takes
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CloseParams {
    id: String,
}

/// Why a `window.*` call failed
#[derive(Debug)]
pub enum WindowError {
    /// The session has no window channel
    Unavailable(String),
    MethodNotFound(String),
    InvalidParams(String),
    /// The window does not exist (anymore)
    NotFound(String),
    Failed(String),
}

/// A compositor-specific window channel
trait Backend {
    fn name(&self) -> &'static str;
    /// The windows, only those of the process when `pid` is given
    fn list(&mut self, pid: Option<u32>) -> Result<Vec<Window>, WindowError>;
    /// Applies the change and returns the window as it is afterwards
    fn update(&mut self, change: &Change) -> Result<Window, WindowError>;
    /// Asks the window to close and returns whether it went away: an application may keep it, e.g. to ask about
    /// unsaved changes
    fn close(&mut self, id: &str) -> Result<bool, WindowError>;
}

/// How long to wait for a window to go away after it was asked to close
const CLOSE_LIMIT: Duration = Duration::from_secs(3);

/// How `wait_until_applied` decides that a window has followed a change
pub struct Settling {
    /// The time without a change after which a window that did change is taken as done
    pub quiet: Duration,
    /// The time after which a window that did not change at all is taken as done: the client refused the change
    pub idle: Duration,
    /// The time after which the wait ends whatever the window does, e.g. one that keeps resizing itself
    pub limit: Duration,
}

/// How long to wait for the clients to follow a change
const SETTLING: Settling = Settling {
    quiet: Duration::from_millis(250),
    idle: Duration::from_millis(750),
    limit: Duration::from_secs(3),
};

/// Whether the window shows everything that the change asks for
fn is_applied(change: &Change, window: &Window) -> bool {
    let frame = &window.frame;
    change.x.is_none_or(|x| frame.x == x)
        && change.y.is_none_or(|y| frame.y == y)
        && change.width.is_none_or(|w| frame.width == w)
        && change.height.is_none_or(|h| frame.height == h)
        && change.maximized.is_none_or(|m| window.maximized == m)
        && change.minimized.is_none_or(|m| window.minimized == m)
        && change.fullscreen.is_none_or(|f| window.fullscreen == f)
        && change.activate.is_none_or(|a| window.active == Some(a))
}

/// Follows the window until it shows the change. Wayland clients follow a change some time after the compositor
/// has taken it, and one may clamp it, so the wait also ends when the window stops changing, or never changes, and
/// at the latest after `limit`.
///
/// `next` waits for the next state of the window for at most the given time and gives `None` if there is none.
fn wait_until_applied(
    change: &Change,
    first: Window,
    settling: &Settling,
    mut next: impl FnMut(Duration) -> Result<Option<Window>, WindowError>,
) -> Result<Window, WindowError> {
    let started = Instant::now();
    let mut current = first.clone();
    let mut changed_at = None;
    while !is_applied(change, &current) {
        // Only a difference from the first state counts: it is what the change has caused so far
        let quiet_until = changed_at.map_or(started + settling.idle, |at| at + settling.quiet);
        let until = quiet_until.min(started + settling.limit);
        let wait = until.saturating_duration_since(Instant::now());
        if wait.is_zero() {
            break;
        }
        match next(wait)? {
            Some(window) => {
                if window != current && window != first {
                    changed_at = Some(Instant::now());
                }
                current = window;
            }
            None => break,
        }
    }
    Ok(current)
}

type Connector = Box<dyn Fn() -> Result<Box<dyn Backend>, String>>;

/// Owns the backend, which is connected on first use and again after a call failed
pub struct Windows {
    backend: Lazy<dyn Backend>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListParams {
    pid: Option<u32>,
}

impl Windows {
    pub fn new() -> Self {
        Self::with_connector(Box::new(connect_to_compositor), RETRY_AFTER)
    }

    fn with_connector(connect: Connector, retry_after: Duration) -> Self {
        Self {
            backend: Lazy::new(connect, retry_after),
        }
    }

    /// Runs a `window.*` method
    pub fn call(&mut self, method: &str, params: &Value) -> Result<Value, WindowError> {
        match method {
            "window.list" => {
                let p: ListParams = parse(params)?;
                self.run(|backend| {
                    let windows = backend.list(p.pid)?;
                    Ok(json!({ "backend": backend.name(), "windows": windows }))
                })
            }
            "window.update" => {
                let change: Change = parse(params)?;
                validate(&change)?;
                self.run(|backend| Ok(json!({ "window": backend.update(&change)? })))
            }
            "window.close" => {
                let p: CloseParams = parse(params)?;
                validate_id(&p.id)?;
                self.run(|backend| Ok(json!({ "closed": backend.close(&p.id)? })))
            }
            other => Err(WindowError::MethodNotFound(format!(
                "method '{other}' is not implemented"
            ))),
        }
    }

    /// Runs an operation on the backend. A failure drops the connection, which may be the cause (KWin restarted, the
    /// bus went away), so that a call after the pause connects again.
    fn run<T>(
        &mut self,
        op: impl FnOnce(&mut dyn Backend) -> Result<T, WindowError>,
    ) -> Result<T, WindowError> {
        let backend = self.backend.get().map_err(WindowError::Unavailable)?;
        let result = op(backend);
        // A channel that is broken stays so for a while, and is not worth a script (and a scan) per request
        if let Err(WindowError::Failed(message) | WindowError::Unavailable(message)) = &result {
            self.backend.lose(message.clone());
        }
        result
    }
}

/// Method names that `Windows::call` handles
pub fn handles(method: &str) -> bool {
    method.starts_with("window.")
}

/// The id goes into a script that runs in the compositor, so it must be a plain identifier
fn validate_id(id: &str) -> Result<(), WindowError> {
    let plain = !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_hexdigit() || matches!(c, '{' | '}' | '-'));
    if plain {
        Ok(())
    } else {
        Err(WindowError::InvalidParams(format!(
            "'{id}' is not a window id"
        )))
    }
}

fn validate(change: &Change) -> Result<(), WindowError> {
    validate_id(&change.id)?;
    for (name, size) in [("width", change.width), ("height", change.height)] {
        if size.is_some_and(|s| s < 1) {
            return Err(WindowError::InvalidParams(format!(
                "{name} must be at least 1"
            )));
        }
    }
    if change.activate == Some(false) {
        return Err(WindowError::InvalidParams(
            "activate can only be true".into(),
        ));
    }
    if change.activate == Some(true) && change.minimized == Some(true) {
        return Err(WindowError::InvalidParams(
            "a window cannot be activated and minimized at once".into(),
        ));
    }
    let unchanged = change
        == &Change {
            id: change.id.clone(),
            ..Change::default()
        };
    if unchanged {
        return Err(WindowError::InvalidParams("nothing to change".into()));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn connect_to_compositor() -> Result<Box<dyn Backend>, String> {
    kwin::connect().or_else(|kwin| {
        mutter::connect().map_err(|mutter| {
            format!(
                "no way to read or move windows was found. KDE (KWin): {kwin}. GNOME (Mutter): {mutter}"
            )
        })
    })
}

#[cfg(not(target_os = "linux"))]
fn connect_to_compositor() -> Result<Box<dyn Backend>, String> {
    Err("window geometry needs a Linux desktop session".into())
}

fn parse<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, WindowError> {
    // A request without params arrives as null; treat it like an empty object
    let value = if params.is_null() {
        json!({})
    } else {
        params.clone()
    };
    serde_json::from_value(value).map_err(|e| WindowError::InvalidParams(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    type Log = Rc<RefCell<Vec<String>>>;

    struct Recorder {
        log: Log,
    }

    fn window(id: &str) -> Window {
        let rect = Rect {
            x: 10,
            y: 20,
            width: 300,
            height: 200,
        };
        Window {
            id: id.into(),
            pid: 42,
            title: "t".into(),
            resource_class: "c".into(),
            desktop_file: "d".into(),
            frame: rect,
            client: rect,
            popup: false,
            minimized: false,
            fullscreen: false,
            maximized: false,
            active: Some(false),
        }
    }

    impl Backend for Recorder {
        fn name(&self) -> &'static str {
            "recorder"
        }
        fn list(&mut self, pid: Option<u32>) -> Result<Vec<Window>, WindowError> {
            self.log.borrow_mut().push(format!("list {pid:?}"));
            Ok(vec![window("{a}")])
        }
        fn update(&mut self, change: &Change) -> Result<Window, WindowError> {
            self.log.borrow_mut().push(format!("update {change:?}"));
            Ok(window(&change.id))
        }
        fn close(&mut self, id: &str) -> Result<bool, WindowError> {
            self.log.borrow_mut().push(format!("close {id}"));
            Ok(true)
        }
    }

    fn windows(log: &Log) -> Windows {
        let log = log.clone();
        Windows::with_connector(
            Box::new(move || Ok(Box::new(Recorder { log: log.clone() }) as Box<dyn Backend>)),
            Duration::ZERO,
        )
    }

    fn code(result: Result<Value, WindowError>) -> &'static str {
        match result {
            Ok(_) => "ok",
            Err(WindowError::Unavailable(_)) => "unavailable",
            Err(WindowError::MethodNotFound(_)) => "not found",
            Err(WindowError::InvalidParams(_)) => "invalid",
            Err(WindowError::NotFound(_)) => "gone",
            Err(WindowError::Failed(_)) => "failed",
        }
    }

    #[test]
    fn reads_a_window_of_an_extension_that_does_not_say_if_it_is_active() {
        let json = r#"{"id":"{a}","pid":1,"title":"t","resourceClass":"c","desktopFile":"d",
            "frame":{"x":0,"y":0,"width":1,"height":1},"client":{"x":0,"y":0,"width":1,"height":1},
            "popup":false,"minimized":false,"fullscreen":false,"maximized":false}"#;
        let window: Window = serde_json::from_str(json).unwrap();
        assert_eq!(window.active, None);
        assert!(!serde_json::to_string(&window).unwrap().contains("active"));
    }

    #[test]
    fn lists_the_windows_of_a_process() {
        let log = Log::default();
        let result = windows(&log)
            .call("window.list", &json!({"pid": 42}))
            .ok()
            .unwrap();
        assert_eq!(result["backend"], "recorder");
        assert_eq!(result["windows"][0]["id"], "{a}");
        assert_eq!(result["windows"][0]["frame"]["width"], 300);
        assert_eq!(*log.borrow(), ["list Some(42)"]);
    }

    fn quick() -> Settling {
        Settling {
            quiet: Duration::from_millis(15),
            idle: Duration::from_millis(30),
            limit: Duration::from_millis(100),
        }
    }

    fn wider(window: &Window, width: i32) -> Window {
        let mut next = window.clone();
        next.frame.width = width;
        next
    }

    /// A source of states that waits for the time it is given when it has none, like the real one
    fn replay(states: Vec<Window>) -> impl FnMut(Duration) -> Result<Option<Window>, WindowError> {
        let mut states = states.into_iter();
        move |timeout| match states.next() {
            Some(window) => Ok(Some(window)),
            None => {
                std::thread::sleep(timeout);
                Ok(None)
            }
        }
    }

    fn width_change(width: i32) -> Change {
        Change {
            id: "{a}".into(),
            width: Some(width),
            ..Change::default()
        }
    }

    #[test]
    fn waits_for_the_client_to_follow() {
        let first = window("{a}");
        let states = vec![wider(&first, 400), wider(&first, 500)];
        let done = wait_until_applied(&width_change(500), first, &quick(), replay(states))
            .ok()
            .unwrap();
        assert_eq!(done.frame.width, 500);
    }

    #[test]
    fn returns_at_once_when_the_change_is_already_shown() {
        let change = Change {
            id: "{a}".into(),
            minimized: Some(false),
            ..Change::default()
        };
        let done = wait_until_applied(&change, window("{a}"), &quick(), |_| {
            panic!("no state is needed")
        });
        assert!(done.is_ok());
    }

    #[test]
    fn stops_when_the_client_clamps_the_change() {
        let first = window("{a}");
        let states = vec![wider(&first, 120)];
        let started = Instant::now();
        let done = wait_until_applied(&width_change(10), first, &quick(), replay(states))
            .ok()
            .unwrap();
        assert_eq!(done.frame.width, 120);
        assert!(started.elapsed() < Duration::from_millis(90));
    }

    #[test]
    fn stops_when_the_client_ignores_the_change() {
        let first = window("{a}");
        let started = Instant::now();
        let done = wait_until_applied(&width_change(10), first.clone(), &quick(), replay(vec![]))
            .ok()
            .unwrap();
        assert_eq!(done, first);
        assert!(started.elapsed() < Duration::from_millis(90));
    }

    #[test]
    fn ends_at_the_limit_for_a_window_that_keeps_changing() {
        let first = window("{a}");
        let mut width = 100;
        let started = Instant::now();
        let done = wait_until_applied(&width_change(10), first.clone(), &quick(), |_| {
            // A new state every few milliseconds, never the one asked for
            std::thread::sleep(Duration::from_millis(3));
            width += 1;
            Ok(Some(wider(&first, width)))
        })
        .ok()
        .unwrap();
        assert!(done.frame.width > 100);
        assert!(started.elapsed() >= Duration::from_millis(100));
        assert!(started.elapsed() < Duration::from_millis(400));
    }

    #[test]
    fn passes_on_a_failed_read() {
        let done = wait_until_applied(&width_change(10), window("{a}"), &quick(), |_| {
            Err(WindowError::NotFound("gone".into()))
        });
        assert!(matches!(done, Err(WindowError::NotFound(_))));
    }

    #[test]
    fn lists_without_params() {
        let log = Log::default();
        assert_eq!(code(windows(&log).call("window.list", &Value::Null)), "ok");
        assert_eq!(*log.borrow(), ["list None"]);
    }

    #[test]
    fn updates_only_the_given_fields() {
        let log = Log::default();
        let params = json!({"id": "{1b-2}", "width": 400, "fullscreen": false});
        assert_eq!(code(windows(&log).call("window.update", &params)), "ok");
        assert!(log.borrow()[0].contains("width: Some(400)"));
        assert!(log.borrow()[0].contains("x: None"));
    }

    #[test]
    fn refuses_bad_updates_before_connecting() {
        let log = Log::default();
        let mut w = windows(&log);
        for params in [
            json!({"id": "x'); evil(); ('"}),
            json!({"id": ""}),
            json!({"id": "{1}"}),
            json!({"id": "{1}", "width": 0}),
            json!({"id": "{1}", "height": -5}),
            json!({"id": "{1}", "width": "wide"}),
            json!({"id": "{1}", "activate": false}),
            json!({"id": "{1}", "activate": true, "minimized": true}),
            json!({"id": "{1}", "bogus": 1}),
            json!({"x": 1}),
        ] {
            assert_eq!(
                code(w.call("window.update", &params)),
                "invalid",
                "{params}"
            );
        }
        assert!(log.borrow().is_empty());
    }

    #[test]
    fn accepts_a_change_that_only_activates() {
        let log = Log::default();
        let params = json!({"id": "{1}", "activate": true});
        assert_eq!(code(windows(&log).call("window.update", &params)), "ok");
        assert!(log.borrow()[0].contains("activate: Some(true)"));
    }

    #[test]
    fn takes_an_activation_as_applied_once_the_window_is_active() {
        let change = Change {
            id: "{a}".into(),
            activate: Some(true),
            ..Change::default()
        };
        let mut shown = window("{a}");
        assert!(!is_applied(&change, &shown));
        shown.active = Some(true);
        assert!(is_applied(&change, &shown));
    }

    #[test]
    fn waits_for_the_window_to_become_active() {
        let change = Change {
            id: "{a}".into(),
            activate: Some(true),
            ..Change::default()
        };
        let first = window("{a}");
        let mut active = first.clone();
        active.active = Some(true);
        let done = wait_until_applied(&change, first, &quick(), replay(vec![active]))
            .ok()
            .unwrap();
        assert_eq!(done.active, Some(true));
    }

    #[test]
    fn closes_a_window_by_its_id_only() {
        let log = Log::default();
        let mut w = windows(&log);
        let result = w.call("window.close", &json!({"id": "{1}"})).ok().unwrap();
        assert_eq!(result["closed"], true);
        for params in [
            json!({"id": "x'); evil(); ('"}),
            json!({"id": "{1}", "x": 1}),
            Value::Null,
        ] {
            assert_eq!(code(w.call("window.close", &params)), "invalid", "{params}");
        }
        assert_eq!(*log.borrow(), ["close {1}"]);
    }

    #[test]
    fn reports_an_unknown_method() {
        let log = Log::default();
        assert_eq!(
            code(windows(&log).call("window.nope", &Value::Null)),
            "not found"
        );
    }

    #[test]
    fn reports_no_channel_and_retries_after_the_pause() {
        let mut w = Windows::with_connector(Box::new(|| Err("no KWin".into())), Duration::ZERO);
        for _ in 0..2 {
            assert!(matches!(
                w.call("window.list", &Value::Null),
                Err(WindowError::Unavailable(m)) if m == "no KWin"
            ));
        }
    }

    #[test]
    fn connects_again_after_a_failed_call() {
        struct Failing;
        impl Backend for Failing {
            fn name(&self) -> &'static str {
                "failing"
            }
            fn list(&mut self, _: Option<u32>) -> Result<Vec<Window>, WindowError> {
                Err(WindowError::Failed("the bus is gone".into()))
            }
            fn update(&mut self, change: &Change) -> Result<Window, WindowError> {
                Err(WindowError::NotFound(change.id.clone()))
            }
            fn close(&mut self, id: &str) -> Result<bool, WindowError> {
                Err(WindowError::NotFound(id.into()))
            }
        }
        let connects = Rc::new(RefCell::new(0));
        let counter = connects.clone();
        let mut w = Windows::with_connector(
            Box::new(move || {
                *counter.borrow_mut() += 1;
                Ok(Box::new(Failing) as Box<dyn Backend>)
            }),
            Duration::ZERO,
        );
        assert_eq!(code(w.call("window.list", &Value::Null)), "failed");
        assert_eq!(code(w.call("window.list", &Value::Null)), "failed");
        assert_eq!(*connects.borrow(), 2);
        // A window that is gone is not a lost connection
        let params = json!({"id": "{1}", "x": 1});
        assert_eq!(code(w.call("window.update", &params)), "gone");
        assert_eq!(code(w.call("window.update", &params)), "gone");
        assert_eq!(*connects.borrow(), 3);
    }

    #[test]
    fn answers_for_a_while_without_trying_a_channel_that_just_failed() {
        struct Failing;
        impl Backend for Failing {
            fn name(&self) -> &'static str {
                "failing"
            }
            fn list(&mut self, _: Option<u32>) -> Result<Vec<Window>, WindowError> {
                Err(WindowError::Failed("script error".into()))
            }
            fn update(&mut self, change: &Change) -> Result<Window, WindowError> {
                Err(WindowError::NotFound(change.id.clone()))
            }
            fn close(&mut self, id: &str) -> Result<bool, WindowError> {
                Err(WindowError::NotFound(id.into()))
            }
        }
        let connects = Rc::new(RefCell::new(0));
        let counter = connects.clone();
        let mut w = Windows::with_connector(
            Box::new(move || {
                *counter.borrow_mut() += 1;
                Ok(Box::new(Failing) as Box<dyn Backend>)
            }),
            Duration::from_secs(60),
        );
        assert_eq!(code(w.call("window.list", &Value::Null)), "failed");
        for _ in 0..3 {
            assert!(matches!(
                w.call("window.list", &Value::Null),
                Err(WindowError::Unavailable(m)) if m == "script error"
            ));
        }
        assert_eq!(*connects.borrow(), 1);
    }

    #[test]
    fn keeps_a_failed_connection_for_the_pause() {
        let tries = Rc::new(RefCell::new(0));
        let counter = tries.clone();
        let mut w = Windows::with_connector(
            Box::new(move || {
                *counter.borrow_mut() += 1;
                Err("no KWin".into())
            }),
            Duration::from_secs(60),
        );
        for _ in 0..3 {
            let _ = w.call("window.list", &Value::Null);
        }
        assert_eq!(*tries.borrow(), 1);
    }
}
