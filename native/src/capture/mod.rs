//! Screen capture: takes a screenshot of the screen, of an area of it or of a window, through the compositor. Wayland gives
//! clients no way to read the screen, so each compositor has its own channel: the ScreenShot2 service of KWin, and for
//! Mutter the extension of the driver (Shell's own screenshot service refuses every client but a few of its own).

#[cfg(target_os = "linux")]
mod kwin;
#[cfg(target_os = "linux")]
mod mutter;

use std::time::{Duration, Instant};

use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::window::Rect;

/// How long a failed connection is not tried again
const RETRY_AFTER: Duration = Duration::from_secs(5);
/// The largest side of an area; no screen is larger, and it keeps the arithmetic of a backend safe
const MAX_SIDE: i32 = 100_000;

/// Why a `capture.*` call failed
#[derive(Debug)]
pub enum CaptureError {
    /// The session has no capture channel
    Unavailable(String),
    MethodNotFound(String),
    InvalidParams(String),
    /// The window does not exist (anymore)
    NotFound(String),
    Failed(String),
}

/// What a screenshot shows
#[derive(Debug, Clone, PartialEq)]
pub enum Target {
    Screen,
    Area(Rect),
    /// A window of the compositor, by the id of `window.list`: with its decorations, and what covers it on the screen
    /// only if the compositor cannot take the window by itself
    Window(String),
}

/// A compositor-specific capture channel
trait Backend {
    fn name(&self) -> &'static str;
    /// @returns The target as a PNG image
    fn screenshot(&mut self, target: &Target) -> Result<Vec<u8>, CaptureError>;
}

type Connector = Box<dyn Fn() -> Result<Box<dyn Backend>, String>>;

/// Owns the backend, which is connected on first use and again after a call failed
pub struct Capture {
    backend: Option<Box<dyn Backend>>,
    connect: Connector,
    failure: Option<(Instant, String)>,
    retry_after: Duration,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScreenshotParams {
    area: Option<Rect>,
    window: Option<String>,
}

impl Capture {
    pub fn new() -> Self {
        Self::with_connector(Box::new(connect_to_compositor), RETRY_AFTER)
    }

    fn with_connector(connect: Connector, retry_after: Duration) -> Self {
        Self {
            backend: None,
            connect,
            failure: None,
            retry_after,
        }
    }

    /// Runs a `capture.*` method
    pub fn call(&mut self, method: &str, params: &Value) -> Result<Value, CaptureError> {
        match method {
            "capture.screenshot" => {
                let p: ScreenshotParams = parse(params)?;
                let target = match (p.area, p.window) {
                    (None, None) => Target::Screen,
                    (Some(area), None) => {
                        validate_area(&area)?;
                        Target::Area(area)
                    }
                    (None, Some(id)) => {
                        validate_window_id(&id)?;
                        Target::Window(id)
                    }
                    (Some(_), Some(_)) => {
                        return Err(CaptureError::InvalidParams(
                            "an area and a window cannot be given together".into(),
                        ))
                    }
                };
                self.run(|backend| {
                    let png = backend.screenshot(&target)?;
                    Ok(json!({
                        "backend": backend.name(),
                        "png": base64::engine::general_purpose::STANDARD.encode(png),
                    }))
                })
            }
            other => Err(CaptureError::MethodNotFound(format!(
                "method '{other}' is not implemented"
            ))),
        }
    }

    /// Runs an operation on the backend. A failure drops the connection, which may be the cause (KWin restarted, the
    /// bus went away), so that a call after the pause connects again.
    fn run<T>(
        &mut self,
        op: impl FnOnce(&mut dyn Backend) -> Result<T, CaptureError>,
    ) -> Result<T, CaptureError> {
        let backend = self.backend()?;
        let result = op(backend.as_mut());
        if let Err(CaptureError::Failed(message) | CaptureError::Unavailable(message)) = &result {
            self.failure = Some((Instant::now(), message.clone()));
            self.backend = None;
        }
        result
    }

    fn backend(&mut self) -> Result<&mut Box<dyn Backend>, CaptureError> {
        if self.backend.is_none() {
            if let Some((at, message)) = &self.failure {
                if at.elapsed() < self.retry_after {
                    return Err(CaptureError::Unavailable(message.clone()));
                }
            }
            match (self.connect)() {
                Ok(backend) => {
                    self.failure = None;
                    self.backend = Some(backend);
                }
                Err(message) => {
                    self.failure = Some((Instant::now(), message.clone()));
                    return Err(CaptureError::Unavailable(message));
                }
            }
        }
        Ok(self.backend.as_mut().expect("connected above"))
    }
}

/// Method names that `Capture::call` handles
pub fn handles(method: &str) -> bool {
    method.starts_with("capture.")
}

fn validate_window_id(id: &str) -> Result<(), CaptureError> {
    // The id goes to the compositor as it is, so it must be a plain identifier like the ones that it hands out
    let plain = !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_hexdigit() || matches!(c, '{' | '}' | '-'));
    if plain {
        Ok(())
    } else {
        Err(CaptureError::InvalidParams(format!(
            "'{id}' is not a window id"
        )))
    }
}

fn validate_area(area: &Rect) -> Result<(), CaptureError> {
    if area.width < 1 || area.height < 1 {
        return Err(CaptureError::InvalidParams(
            "the width and height of the area must be at least 1".into(),
        ));
    }
    let fits = |start: i32, size: i32| {
        start.abs() <= MAX_SIDE && size <= MAX_SIDE && start.checked_add(size).is_some()
    };
    if !fits(area.x, area.width) || !fits(area.y, area.height) {
        return Err(CaptureError::InvalidParams(format!(
            "the area is larger than {MAX_SIDE} pixels"
        )));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn connect_to_compositor() -> Result<Box<dyn Backend>, String> {
    kwin::connect().or_else(|kwin| {
        mutter::connect().map_err(|mutter| {
            format!("no way to take screenshots was found. KDE (KWin): {kwin}. GNOME (Mutter): {mutter}")
        })
    })
}

#[cfg(not(target_os = "linux"))]
fn connect_to_compositor() -> Result<Box<dyn Backend>, String> {
    Err("screenshots need a Linux desktop session".into())
}

fn parse<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, CaptureError> {
    // A request without params arrives as null; treat it like an empty object
    let value = if params.is_null() {
        json!({})
    } else {
        params.clone()
    };
    serde_json::from_value(value).map_err(|e| CaptureError::InvalidParams(e.to_string()))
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

    impl Backend for Recorder {
        fn name(&self) -> &'static str {
            "recorder"
        }
        fn screenshot(&mut self, target: &Target) -> Result<Vec<u8>, CaptureError> {
            self.log.borrow_mut().push(format!("screenshot {target:?}"));
            Ok(vec![0x89, b'P', b'N', b'G'])
        }
    }

    fn capture(log: &Log) -> Capture {
        let log = log.clone();
        Capture::with_connector(
            Box::new(move || Ok(Box::new(Recorder { log: log.clone() }) as Box<dyn Backend>)),
            Duration::ZERO,
        )
    }

    fn code(result: Result<Value, CaptureError>) -> &'static str {
        match result {
            Ok(_) => "ok",
            Err(CaptureError::Unavailable(_)) => "unavailable",
            Err(CaptureError::MethodNotFound(_)) => "not found",
            Err(CaptureError::InvalidParams(_)) => "invalid",
            Err(CaptureError::NotFound(_)) => "gone",
            Err(CaptureError::Failed(_)) => "failed",
        }
    }

    #[test]
    fn takes_a_screenshot_of_the_screen_as_base64() {
        let log = Log::default();
        let result = capture(&log)
            .call("capture.screenshot", &Value::Null)
            .ok()
            .unwrap();
        assert_eq!(result["backend"], "recorder");
        assert_eq!(result["png"], "iVBORw==");
        assert_eq!(*log.borrow(), ["screenshot Screen"]);
    }

    #[test]
    fn takes_a_screenshot_of_an_area() {
        let log = Log::default();
        let params = json!({"area": {"x": 10, "y": -5, "width": 300, "height": 200}});
        capture(&log)
            .call("capture.screenshot", &params)
            .ok()
            .unwrap();
        assert_eq!(
            *log.borrow(),
            ["screenshot Area(Rect { x: 10, y: -5, width: 300, height: 200 })"]
        );
    }

    #[test]
    fn takes_a_screenshot_of_a_window() {
        let log = Log::default();
        let params = json!({"window": "{6f1a-02}"});
        capture(&log)
            .call("capture.screenshot", &params)
            .ok()
            .unwrap();
        assert_eq!(*log.borrow(), [r#"screenshot Window("{6f1a-02}")"#]);
    }

    #[test]
    fn refuses_a_window_id_that_is_not_plain_or_given_with_an_area() {
        let log = Log::default();
        let mut capture = capture(&log);
        for params in [
            json!({"window": ""}),
            json!({"window": "a b"}),
            json!({"window": "x".repeat(10)}),
            json!({"window": "a".repeat(65)}),
            json!({"window": "1", "area": {"x": 0, "y": 0, "width": 5, "height": 5}}),
        ] {
            assert_eq!(
                code(capture.call("capture.screenshot", &params)),
                "invalid",
                "{params}"
            );
        }
        assert!(log.borrow().is_empty());
    }

    #[test]
    fn refuses_an_area_without_size_or_too_large_before_connecting() {
        let log = Log::default();
        let mut capture = capture(&log);
        for area in [
            json!({"x": 0, "y": 0, "width": 0, "height": 5}),
            json!({"x": 0, "y": 0, "width": 5, "height": -1}),
            json!({"x": 0, "y": 0, "width": 200_000, "height": 5}),
            json!({"x": i32::MAX, "y": 0, "width": 5, "height": 5}),
        ] {
            let result = capture.call("capture.screenshot", &json!({ "area": area }));
            assert_eq!(code(result), "invalid", "{area}");
        }
        assert_eq!(
            code(capture.call("capture.screenshot", &json!({"area": {"x": 1}}))),
            "invalid"
        );
        assert_eq!(
            code(capture.call("capture.screenshot", &json!({"whole": true}))),
            "invalid"
        );
        assert!(log.borrow().is_empty());
    }

    #[test]
    fn reports_an_unknown_method_as_not_found() {
        let log = Log::default();
        assert_eq!(
            code(capture(&log).call("capture.record", &Value::Null)),
            "not found"
        );
    }

    #[test]
    fn reports_a_session_without_a_channel_as_unavailable_and_waits_before_trying_again() {
        let mut capture = Capture::with_connector(
            Box::new(|| Err("nothing here".into())),
            Duration::from_secs(60),
        );
        assert_eq!(
            code(capture.call("capture.screenshot", &Value::Null)),
            "unavailable"
        );
        assert_eq!(
            code(capture.call("capture.screenshot", &Value::Null)),
            "unavailable"
        );
    }
}
