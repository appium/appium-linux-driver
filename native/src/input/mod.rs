//! The `input.*` methods: pointer and keyboard input that the compositor injects as if a person did it.

mod keys;
#[cfg(target_os = "linux")]
mod libei;

use serde::Deserialize;
use serde_json::{json, Value};

/// A compositor-specific way to inject input
pub trait Backend {
    fn name(&self) -> &'static str;
    /// The logical screen area that absolute pointer coordinates refer to: x, y, width, height
    fn region(&self) -> (u32, u32, u32, u32);
    fn pointer_move(&mut self, x: f64, y: f64) -> Result<(), String>;
    /// `code` is a Linux evdev button code, e.g. 0x110 for the left button
    fn button(&mut self, code: u32, down: bool) -> Result<(), String>;
    /// `code` is a Linux evdev key code
    fn key(&mut self, code: u32, down: bool) -> Result<(), String>;
}

/// Why an `input.*` call failed
pub enum InputError {
    /// No supported compositor channel exists in this session
    Unavailable(String),
    InvalidParams(String),
    Failed(String),
}

type Connector = Box<dyn Fn() -> Result<Box<dyn Backend>, String>>;

/// Owns the backend, which is connected on first use
pub struct Input {
    backend: Option<Box<dyn Backend>>,
    connect: Connector,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MoveParams {
    x: f64,
    y: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ButtonParams {
    /// W3C numbering: 0 left, 1 middle, 2 right, 3 back, 4 forward
    button: u32,
    down: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeyParams {
    code: u32,
    down: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TypeParams {
    text: String,
}

const BUTTONS: [u32; 5] = [0x110, 0x112, 0x111, 0x113, 0x114];

impl Input {
    pub fn new() -> Self {
        Self::with_connector(Box::new(connect_to_compositor))
    }

    fn with_connector(connect: Connector) -> Self {
        Self {
            backend: None,
            connect,
        }
    }

    /// Runs an `input.*` method
    pub fn call(&mut self, method: &str, params: &Value) -> Result<Value, InputError> {
        match method {
            "input.info" => {
                let backend = self.backend()?;
                let (x, y, width, height) = backend.region();
                Ok(
                    json!({"backend": backend.name(), "region": {"x": x, "y": y, "width": width, "height": height}}),
                )
            }
            "input.pointerMove" => {
                let p: MoveParams = parse(params)?;
                if !(p.x.is_finite() && p.y.is_finite()) {
                    return Err(InputError::InvalidParams("x and y must be finite".into()));
                }
                self.backend()?
                    .pointer_move(p.x, p.y)
                    .map_err(InputError::Failed)?;
                Ok(json!({}))
            }
            "input.button" => {
                let p: ButtonParams = parse(params)?;
                let code = *BUTTONS.get(p.button as usize).ok_or_else(|| {
                    InputError::InvalidParams(format!("unknown button {}; use 0 to 4", p.button))
                })?;
                self.backend()?
                    .button(code, p.down)
                    .map_err(InputError::Failed)?;
                Ok(json!({}))
            }
            "input.key" => {
                let p: KeyParams = parse(params)?;
                self.backend()?
                    .key(p.code, p.down)
                    .map_err(InputError::Failed)?;
                Ok(json!({}))
            }
            "input.type" => {
                let p: TypeParams = parse(params)?;
                self.type_text(&p.text)?;
                Ok(json!({}))
            }
            other => Err(InputError::InvalidParams(format!(
                "method '{other}' is not implemented"
            ))),
        }
    }

    fn backend(&mut self) -> Result<&mut Box<dyn Backend>, InputError> {
        if self.backend.is_none() {
            self.backend = Some((self.connect)().map_err(InputError::Unavailable)?);
        }
        Ok(self.backend.as_mut().expect("connected above"))
    }

    fn type_text(&mut self, text: &str) -> Result<(), InputError> {
        // Resolve every character first, so that an unsupported one types nothing
        let keys = text
            .chars()
            .map(|c| {
                keys::key_for_char(c).ok_or_else(|| {
                    InputError::InvalidParams(format!(
                        "cannot type {c:?}: only characters of the US keyboard layout are supported"
                    ))
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        let backend = self.backend()?;
        for (code, shift) in keys {
            let mut press = || -> Result<(), String> {
                if shift {
                    backend.key(keys::KEY_LEFTSHIFT, true)?;
                }
                backend.key(code, true)?;
                backend.key(code, false)?;
                if shift {
                    backend.key(keys::KEY_LEFTSHIFT, false)?;
                }
                Ok(())
            };
            press().map_err(InputError::Failed)?;
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn connect_to_compositor() -> Result<Box<dyn Backend>, String> {
    libei::connect()
}

#[cfg(not(target_os = "linux"))]
fn connect_to_compositor() -> Result<Box<dyn Backend>, String> {
    Err("input injection needs a Linux desktop session".into())
}

/// Method names that `Input::call` handles
pub fn handles(method: &str) -> bool {
    method.starts_with("input.")
}

fn parse<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, InputError> {
    // A request without params arrives as null; treat it like an empty object
    let value = if params.is_null() {
        json!({})
    } else {
        params.clone()
    };
    serde_json::from_value(value).map_err(|e| InputError::InvalidParams(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    type Log = Rc<RefCell<Vec<String>>>;

    struct Recorder(Log);

    impl Backend for Recorder {
        fn name(&self) -> &'static str {
            "recorder"
        }
        fn region(&self) -> (u32, u32, u32, u32) {
            (0, 0, 1280, 800)
        }
        fn pointer_move(&mut self, x: f64, y: f64) -> Result<(), String> {
            self.0.borrow_mut().push(format!("move {x} {y}"));
            Ok(())
        }
        fn button(&mut self, code: u32, down: bool) -> Result<(), String> {
            self.0.borrow_mut().push(format!("button {code:#x} {down}"));
            Ok(())
        }
        fn key(&mut self, code: u32, down: bool) -> Result<(), String> {
            self.0.borrow_mut().push(format!("key {code} {down}"));
            Ok(())
        }
    }

    fn input() -> (Input, Log) {
        let log = Log::default();
        let shared = log.clone();
        let input = Input::with_connector(Box::new(move || {
            Ok(Box::new(Recorder(shared.clone())) as Box<dyn Backend>)
        }));
        (input, log)
    }

    #[test]
    fn reports_the_backend_and_region() {
        let (mut input, _) = input();
        let info = input.call("input.info", &Value::Null).ok().unwrap();
        assert_eq!(info["backend"], "recorder");
        assert_eq!(info["region"]["width"], 1280);
    }

    #[test]
    fn moves_and_presses_buttons() {
        let (mut input, log) = input();
        assert!(input
            .call("input.pointerMove", &json!({"x": 10.5, "y": 20}))
            .is_ok());
        assert!(input
            .call("input.button", &json!({"button": 2, "down": true}))
            .is_ok());
        assert_eq!(*log.borrow(), ["move 10.5 20", "button 0x111 true"]);
    }

    #[test]
    fn rejects_unknown_buttons_and_bad_params() {
        let (mut input, log) = input();
        for (method, params) in [
            ("input.button", json!({"button": 9, "down": true})),
            ("input.button", json!({"button": 0})),
            ("input.pointerMove", json!({"x": 1, "y": 2, "z": 3})),
            ("input.key", json!({"code": "a", "down": true})),
        ] {
            assert!(
                matches!(
                    input.call(method, &params),
                    Err(InputError::InvalidParams(_))
                ),
                "{method} {params}"
            );
        }
        assert!(log.borrow().is_empty());
    }

    #[test]
    fn types_text_with_shift_for_capitals() {
        let (mut input, log) = input();
        assert!(input.call("input.type", &json!({"text": "aB"})).is_ok());
        assert_eq!(
            *log.borrow(),
            [
                "key 30 true",
                "key 30 false",
                "key 42 true",
                "key 48 true",
                "key 48 false",
                "key 42 false"
            ]
        );
    }

    #[test]
    fn types_nothing_when_a_character_is_unsupported() {
        let (mut input, log) = input();
        let result = input.call("input.type", &json!({"text": "ab€"}));
        assert!(matches!(result, Err(InputError::InvalidParams(m)) if m.contains('€')));
        assert!(log.borrow().is_empty());
    }

    #[test]
    fn reports_a_missing_compositor_channel() {
        let mut input = Input::with_connector(Box::new(|| Err("no compositor".into())));
        let result = input.call("input.key", &json!({"code": 30, "down": true}));
        assert!(matches!(result, Err(InputError::Unavailable(m)) if m == "no compositor"));
    }
}
