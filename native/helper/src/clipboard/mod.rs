//! Clipboard: reads and sets the text of the clipboard of the session. Wayland gives a client the clipboard only while
//! it has the focus, unless the compositor offers the data-control protocol (KWin does). Mutter does not, so the
//! extension of the driver reads and sets it inside the shell.

#[cfg(target_os = "linux")]
mod mutter;
#[cfg(target_os = "linux")]
mod wayland;

use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::compositor::{Lazy, RETRY_AFTER};

/// Why a `clipboard.*` call failed
#[derive(Debug)]
pub enum ClipboardError {
    /// The session has no clipboard channel
    Unavailable(String),
    MethodNotFound(String),
    InvalidParams(String),
    /// The compositor or the program that owns the clipboard refused or failed the request
    Failed(String),
    /// The connection to the compositor is gone or broken: the backend is dropped and connected again after a pause
    Disconnected(String),
}

/// Owns the backend, which is connected on first use and again after the connection was lost
pub struct Clipboard {
    backend: Lazy<dyn Backend>,
}

impl Clipboard {
    pub fn new() -> Self {
        Self::with_connector(Box::new(connect_to_compositor), RETRY_AFTER)
    }

    /// Runs a `clipboard.*` method
    pub fn call(&mut self, method: &str, params: &Value) -> Result<Value, ClipboardError> {
        // The program that owns the clipboard has this long from here to hand over its content
        let deadline = Instant::now() + BUDGET;
        match method {
            "clipboard.getText" => self.run(|backend| {
                let text = backend.get_text(deadline)?;
                Ok(json!({ "backend": backend.name(), "text": text }))
            }),
            "clipboard.setText" => {
                let SetTextParams { text } = parse(params)?;
                validate_text(&text)?;
                self.run(|backend| {
                    backend.set_text(&text, deadline)?;
                    Ok(json!({ "backend": backend.name() }))
                })
            }
            other => Err(ClipboardError::MethodNotFound(format!(
                "method '{other}' is not implemented"
            ))),
        }
    }

    fn with_connector(connect: Connector, retry_after: Duration) -> Self {
        Self {
            backend: Lazy::new(connect, retry_after),
        }
    }

    /// Runs an operation on the backend. Only a lost connection drops it: a clipboard owner that is slow or refuses says
    /// nothing about the next request.
    fn run<T>(
        &mut self,
        op: impl FnOnce(&mut dyn Backend) -> Result<T, ClipboardError>,
    ) -> Result<T, ClipboardError> {
        let backend = self.backend.get().map_err(ClipboardError::Unavailable)?;
        let result = op(backend);
        if let Err(ClipboardError::Disconnected(message)) = &result {
            self.backend.lose(message.clone());
        }
        result
    }
}

/// Method names that `Clipboard::call` handles
pub fn handles(method: &str) -> bool {
    method.starts_with("clipboard.")
}

/// The largest text, in bytes of UTF-8. A request line is limited too, and the text is escaped in it.
const MAX_TEXT_BYTES: usize = 1 << 20;
/// How long the program that owns the clipboard has to hand over its content; the extension of GNOME waits for the
/// same time. The driver gives up at 30 s.
const BUDGET: Duration = Duration::from_secs(8);
/// How long one call to the compositor may take
#[cfg(target_os = "linux")]
const BUS_TIMEOUT: Duration = Duration::from_secs(10);

/// A compositor-specific clipboard channel
trait Backend {
    fn name(&self) -> &'static str;
    /// @returns The text of the clipboard; empty if it holds none
    fn get_text(&mut self, deadline: Instant) -> Result<String, ClipboardError>;
    /// Makes the text the content of the clipboard, which stays until another program takes over
    fn set_text(&mut self, text: &str, deadline: Instant) -> Result<(), ClipboardError>;
}

type Connector = Box<dyn Fn() -> Result<Box<dyn Backend>, String>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetTextParams {
    text: String,
}

fn validate_text(text: &str) -> Result<(), ClipboardError> {
    if text.len() > MAX_TEXT_BYTES {
        return Err(ClipboardError::InvalidParams(format!(
            "the text is longer than {MAX_TEXT_BYTES} bytes"
        )));
    }
    // The session bus cannot carry it, and a program that reads the clipboard as a C string would cut it
    if text.contains('\0') {
        return Err(ClipboardError::InvalidParams(
            "the text contains a NUL character".into(),
        ));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn connect_to_compositor() -> Result<Box<dyn Backend>, String> {
    wayland::connect().or_else(|wayland| {
        mutter::connect().map_err(|mutter| {
            format!("no way to reach the clipboard was found. Wayland data-control (KDE): {wayland}. GNOME (Mutter): {mutter}")
        })
    })
}

#[cfg(not(target_os = "linux"))]
fn connect_to_compositor() -> Result<Box<dyn Backend>, String> {
    Err("the clipboard needs a Linux desktop session".into())
}

fn parse<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, ClipboardError> {
    // A request without params arrives as null; treat it like an empty object
    let value = if params.is_null() {
        json!({})
    } else {
        params.clone()
    };
    serde_json::from_value(value).map_err(|e| ClipboardError::InvalidParams(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    type Log = Rc<RefCell<Vec<String>>>;

    struct Recorder {
        log: Log,
        text: String,
        fail: Option<fn() -> ClipboardError>,
    }

    impl Backend for Recorder {
        fn name(&self) -> &'static str {
            "recorder"
        }
        fn get_text(&mut self, _deadline: Instant) -> Result<String, ClipboardError> {
            self.log.borrow_mut().push("get".into());
            match self.fail {
                Some(fail) => Err(fail()),
                None => Ok(self.text.clone()),
            }
        }
        fn set_text(&mut self, text: &str, _deadline: Instant) -> Result<(), ClipboardError> {
            self.log.borrow_mut().push(format!("set {text}"));
            self.text = text.to_string();
            Ok(())
        }
    }

    fn clipboard(log: &Log, fail: Option<fn() -> ClipboardError>) -> Clipboard {
        let log = log.clone();
        Clipboard::with_connector(
            Box::new(move || {
                log.borrow_mut().push("connect".into());
                Ok(Box::new(Recorder {
                    log: log.clone(),
                    text: String::new(),
                    fail,
                }) as Box<dyn Backend>)
            }),
            Duration::ZERO,
        )
    }

    fn code(result: Result<Value, ClipboardError>) -> &'static str {
        match result {
            Ok(_) => "ok",
            Err(ClipboardError::Unavailable(_)) => "unavailable",
            Err(ClipboardError::MethodNotFound(_)) => "not found",
            Err(ClipboardError::InvalidParams(_)) => "invalid",
            Err(ClipboardError::Failed(_)) => "failed",
            Err(ClipboardError::Disconnected(_)) => "disconnected",
        }
    }

    #[test]
    fn sets_the_text_and_reads_it_back() {
        let log = Log::default();
        let mut clipboard = clipboard(&log, None);
        let set = clipboard
            .call("clipboard.setText", &json!({"text": "héllo\n"}))
            .unwrap();
        assert_eq!(set, json!({"backend": "recorder"}));
        let got = clipboard.call("clipboard.getText", &Value::Null).unwrap();
        assert_eq!(got, json!({"backend": "recorder", "text": "héllo\n"}));
        assert_eq!(*log.borrow(), ["connect", "set héllo\n", "get"]);
    }

    #[test]
    fn accepts_an_empty_text() {
        let log = Log::default();
        let result = clipboard(&log, None).call("clipboard.setText", &json!({"text": ""}));
        assert_eq!(code(result), "ok");
    }

    #[test]
    fn refuses_a_text_that_is_too_long_or_has_a_nul_before_connecting() {
        let log = Log::default();
        let mut clipboard = clipboard(&log, None);
        let long = "x".repeat(MAX_TEXT_BYTES + 1);
        for text in [long.as_str(), "a\0b"] {
            let result = clipboard.call("clipboard.setText", &json!({ "text": text }));
            assert_eq!(code(result), "invalid");
        }
        assert!(log.borrow().is_empty());
    }

    #[test]
    fn refuses_params_that_do_not_fit() {
        let log = Log::default();
        let mut clipboard = clipboard(&log, None);
        for params in [json!({}), json!({"text": 5}), json!({"text": "a", "x": 1})] {
            assert_eq!(
                code(clipboard.call("clipboard.setText", &params)),
                "invalid"
            );
        }
    }

    #[test]
    fn reports_an_unknown_method() {
        let log = Log::default();
        let result = clipboard(&log, None).call("clipboard.nope", &Value::Null);
        assert_eq!(code(result), "not found");
    }

    #[test]
    fn keeps_the_backend_after_a_failure_but_not_after_a_disconnect() {
        let log = Log::default();
        let mut failing = clipboard(&log, Some(|| ClipboardError::Failed("slow".into())));
        assert_eq!(
            code(failing.call("clipboard.getText", &Value::Null)),
            "failed"
        );
        assert_eq!(
            code(failing.call("clipboard.getText", &Value::Null)),
            "failed"
        );
        assert_eq!(log.borrow().iter().filter(|l| *l == "connect").count(), 1);

        let log = Log::default();
        let mut lost = clipboard(&log, Some(|| ClipboardError::Disconnected("gone".into())));
        assert_eq!(
            code(lost.call("clipboard.getText", &Value::Null)),
            "disconnected"
        );
        assert_eq!(
            code(lost.call("clipboard.getText", &Value::Null)),
            "disconnected"
        );
        assert_eq!(log.borrow().iter().filter(|l| *l == "connect").count(), 2);
    }

    #[test]
    fn reports_the_reason_when_there_is_no_backend() {
        let mut clipboard = Clipboard::with_connector(
            Box::new(|| Err("no clipboard".to_string())),
            Duration::from_secs(60),
        );
        let result = clipboard.call("clipboard.getText", &Value::Null);
        assert!(matches!(result, Err(ClipboardError::Unavailable(m)) if m == "no clipboard"));
    }
}
