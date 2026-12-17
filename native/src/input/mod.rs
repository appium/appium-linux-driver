//! The `input.*` methods: pointer and keyboard input that the compositor injects as if a person did it.

mod keys;
#[cfg(target_os = "linux")]
mod kwin;
#[cfg(target_os = "linux")]
mod libei;

use serde::Deserialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

/// How long a failed connection to the compositor is reported without trying again
const RETRY_AFTER: Duration = Duration::from_secs(5);
/// The longest text of one `input.type`; it is typed key by key, so it takes a while
const MAX_TYPE_CHARS: usize = 10_000;
const US_LAYOUT: &str = "us";
const BUTTONS: [u32; 5] = [0x110, 0x112, 0x111, 0x113, 0x114];

/// Why a backend could not inject input
pub enum BackendError {
    /// The connection to the compositor is gone; the next call connects again
    Lost(String),
    /// The request cannot be carried out, e.g. a pointer position outside the screen
    Invalid(String),
    Failed(String),
}

/// A compositor-specific way to inject input
pub trait Backend {
    fn name(&self) -> &'static str;
    /// The logical screen area that absolute pointer coordinates refer to: x, y, width, height
    fn region(&self) -> (i32, i32, u32, u32);
    /// The keyboard layout of the session, e.g. `us`, if the compositor tells it
    fn layout(&self) -> Option<String>;
    fn pointer_move(&mut self, x: f64, y: f64) -> Result<(), BackendError>;
    /// `code` is a Linux evdev button code, e.g. 0x110 for the left button
    fn button(&mut self, code: u32, down: bool) -> Result<(), BackendError>;
    /// `code` is a Linux evdev key code
    fn key(&mut self, code: u32, down: bool) -> Result<(), BackendError>;
    /// Called after every operation; a backend that queues requests sends and confirms them here
    fn flush(&mut self) -> Result<(), BackendError> {
        Ok(())
    }
}

/// Why an `input.*` call failed
pub enum InputError {
    /// No supported compositor channel exists in this session
    Unavailable(String),
    MethodNotFound(String),
    InvalidParams(String),
    Failed(String),
}

type Connector = Box<dyn Fn() -> Result<Box<dyn Backend>, String>>;

/// Owns the backend, which is connected on first use and again after the connection is lost
pub struct Input {
    backend: Option<Box<dyn Backend>>,
    connect: Connector,
    failure: Option<(Instant, String)>,
    retry_after: Duration,
    keys: KeyState,
}

/// The keys that `input.key` holds, so that `input.release` can let them go
#[derive(Default)]
struct KeyState {
    held: Vec<u32>,
    /// Keys whose Shift was pressed for them, not by the caller
    auto_shift: Vec<u32>,
}

impl KeyState {
    /// Returns whether the key changed its state: a release of a key that is not held, and a repeated press, do
    /// nothing, as W3C wants
    fn press(
        &mut self,
        backend: &mut dyn Backend,
        code: u32,
        down: bool,
    ) -> Result<bool, BackendError> {
        if self.held.contains(&code) == down {
            return Ok(false);
        }
        backend.key(code, down)?;
        self.held.retain(|&c| c != code);
        if down {
            self.held.push(code);
        }
        Ok(true)
    }

    fn press_char(
        &mut self,
        backend: &mut dyn Backend,
        c: char,
        down: bool,
    ) -> Result<bool, BackendError> {
        let (code, shift) = keys::key_for_char(c).ok_or_else(|| {
            BackendError::Invalid(format!(
                "cannot press {c:?}: only characters of the US keyboard layout are supported"
            ))
        })?;
        ensure_us_layout(backend)?;
        if self.held.contains(&code) == down {
            return Ok(false);
        }
        if down {
            if shift && !self.held.contains(&keys::KEY_LEFTSHIFT) {
                self.press(backend, keys::KEY_LEFTSHIFT, true)?;
                self.auto_shift.push(code);
            }
            return self.press(backend, code, true);
        }
        self.press(backend, code, false)?;
        if let Some(index) = self.auto_shift.iter().position(|&k| k == code) {
            self.auto_shift.remove(index);
            self.press(backend, keys::KEY_LEFTSHIFT, false)?;
        }
        Ok(true)
    }

    /// Releases every held key, the last pressed first; reports the first failure after trying all
    fn release_all(&mut self, backend: &mut dyn Backend) -> Result<(), BackendError> {
        let mut first_error = None;
        for code in std::mem::take(&mut self.held).into_iter().rev() {
            if let Err(e) = backend.key(code, false) {
                first_error.get_or_insert(e);
            }
        }
        self.auto_shift.clear();
        first_error.map_or(Ok(()), Err)
    }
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
    /// A Linux evdev key code; exactly one of `code` and `char` is given
    code: Option<u32>,
    /// A character of the US layout; Shift is pressed with it when it needs it
    char: Option<String>,
    down: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TypeParams {
    text: String,
}

impl Input {
    pub fn new() -> Self {
        Self::with_connector(Box::new(connect_to_compositor), RETRY_AFTER)
    }

    fn with_connector(connect: Connector, retry_after: Duration) -> Self {
        Self {
            backend: None,
            connect,
            failure: None,
            retry_after,
            keys: KeyState::default(),
        }
    }

    /// Runs an `input.*` method
    pub fn call(&mut self, method: &str, params: &Value) -> Result<Value, InputError> {
        match method {
            "input.info" => self.run(|backend, _| {
                let (x, y, width, height) = backend.region();
                Ok(json!({
                    "backend": backend.name(),
                    "region": {"x": x, "y": y, "width": width, "height": height},
                    "layout": backend.layout(),
                }))
            }),
            "input.pointerMove" => {
                let p: MoveParams = parse(params)?;
                if !(p.x.is_finite() && p.y.is_finite()) {
                    return Err(InputError::InvalidParams("x and y must be finite".into()));
                }
                self.run(|backend, _| backend.pointer_move(p.x, p.y).map(|()| json!({})))
            }
            "input.button" => {
                let p: ButtonParams = parse(params)?;
                let code = *BUTTONS.get(p.button as usize).ok_or_else(|| {
                    InputError::InvalidParams(format!("unknown button {}; use 0 to 4", p.button))
                })?;
                self.run(|backend, _| backend.button(code, p.down).map(|()| json!({})))
            }
            "input.key" => {
                let p: KeyParams = parse(params)?;
                let mut chars = p.char.iter().flat_map(|c| c.chars());
                let key = match (p.code, chars.next(), chars.next()) {
                    (Some(code), None, _) => Key::Code(code),
                    (None, Some(c), None) => Key::Char(c),
                    _ => {
                        return Err(InputError::InvalidParams(
                            "give either code or a single char".into(),
                        ))
                    }
                };
                self.run(|backend, keys| {
                    match key {
                        Key::Code(code) => keys.press(backend, code, p.down),
                        Key::Char(c) => keys.press_char(backend, c, p.down),
                    }
                    .map(|changed| json!({ "changed": changed }))
                })
            }
            "input.release" => {
                // Nothing to release without a connection or held keys, so do not connect for it
                if self.backend.is_none() || self.keys.held.is_empty() {
                    return Ok(json!({}));
                }
                self.run(|backend, keys| keys.release_all(backend).map(|()| json!({})))
            }
            "input.type" => {
                let p: TypeParams = parse(params)?;
                let keys = keys_of(&p.text)?;
                self.run(|backend, state| {
                    let shift_held = state.held.contains(&keys::KEY_LEFTSHIFT);
                    type_keys(backend, &keys, shift_held).map(|()| json!({}))
                })
            }
            other => Err(InputError::MethodNotFound(format!(
                "method '{other}' is not implemented"
            ))),
        }
    }

    /// Runs an operation on the backend; a lost connection is dropped, so that the next call connects again
    fn run<T>(
        &mut self,
        op: impl FnOnce(&mut dyn Backend, &mut KeyState) -> Result<T, BackendError>,
    ) -> Result<T, InputError> {
        self.backend()?;
        let backend = self.backend.as_mut().expect("connected above");
        let result = op(backend.as_mut(), &mut self.keys);
        // Flush after a failure too, so that the releases queued by the cleanup are sent
        let flushed = backend.flush();
        result
            .and_then(|value| flushed.map(|()| value))
            .map_err(|e| {
                if matches!(e, BackendError::Lost(_)) {
                    self.backend = None;
                    self.keys = KeyState::default();
                }
                e.into()
            })
    }

    fn backend(&mut self) -> Result<&mut Box<dyn Backend>, InputError> {
        if self.backend.is_none() {
            if let Some((at, message)) = &self.failure {
                if at.elapsed() < self.retry_after {
                    return Err(InputError::Unavailable(message.clone()));
                }
            }
            match (self.connect)() {
                Ok(backend) => {
                    self.failure = None;
                    self.backend = Some(backend);
                }
                Err(message) => {
                    self.failure = Some((Instant::now(), message.clone()));
                    return Err(InputError::Unavailable(message));
                }
            }
        }
        Ok(self.backend.as_mut().expect("connected above"))
    }
}

impl From<BackendError> for InputError {
    fn from(e: BackendError) -> Self {
        match e {
            BackendError::Invalid(message) => InputError::InvalidParams(message),
            BackendError::Lost(message) | BackendError::Failed(message) => {
                InputError::Failed(message)
            }
        }
    }
}

/// Method names that `Input::call` handles
pub fn handles(method: &str) -> bool {
    method.starts_with("input.")
}

/// Checks that a pointer position is on the screen area that the pointer can reach
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn ensure_inside(
    (x0, y0, width, height): (i32, i32, u32, u32),
    x: f64,
    y: f64,
) -> Result<(), BackendError> {
    let (left, top) = (f64::from(x0), f64::from(y0));
    let (right, bottom) = (left + f64::from(width), top + f64::from(height));
    if width == 0 || height == 0 {
        return Err(BackendError::Failed(
            "the pointer has no screen area".into(),
        ));
    }
    if x < left || x >= right || y < top || y >= bottom {
        return Err(BackendError::Invalid(format!(
            "the position ({x}, {y}) is outside the screen area ({x0}, {y0}, {width}x{height})"
        )));
    }
    Ok(())
}

/// Resolves every character first, so that an unsupported one types nothing
fn keys_of(text: &str) -> Result<Vec<(u32, bool)>, InputError> {
    if text.chars().count() > MAX_TYPE_CHARS {
        return Err(InputError::InvalidParams(format!(
            "the text is longer than {MAX_TYPE_CHARS} characters; type it in parts"
        )));
    }
    text.chars()
        .map(|c| {
            keys::key_for_char(c).ok_or_else(|| {
                InputError::InvalidParams(format!(
                    "cannot type {c:?}: only characters of the US keyboard layout are supported"
                ))
            })
        })
        .collect()
}

/// What `input.key` presses
enum Key {
    Code(u32),
    Char(char),
}

fn ensure_us_layout(backend: &dyn Backend) -> Result<(), BackendError> {
    match backend.layout().filter(|l| l != US_LAYOUT) {
        Some(layout) => Err(BackendError::Invalid(format!(
            "the keyboard layout is '{layout}' and characters are supported only on 'us'; send key codes with input.key"
        ))),
        None => Ok(()),
    }
}

/// Types the keys; a Shift that the caller holds is left alone, so a text can follow a held modifier
fn type_keys(
    backend: &mut dyn Backend,
    keys: &[(u32, bool)],
    shift_held: bool,
) -> Result<(), BackendError> {
    ensure_us_layout(backend)?;
    for &(code, shift) in keys {
        let mut down = Vec::new();
        if let Err(e) = tap(backend, code, shift && !shift_held, &mut down) {
            // Do not leave Shift or the key held for the input that follows
            for held in down {
                let _ = backend.key(held, false);
            }
            return Err(e);
        }
    }
    Ok(())
}

/// Presses and releases a key; `down` collects the keys that are held at any moment
fn tap(
    backend: &mut dyn Backend,
    code: u32,
    shift: bool,
    down: &mut Vec<u32>,
) -> Result<(), BackendError> {
    if shift {
        backend.key(keys::KEY_LEFTSHIFT, true)?;
        down.push(keys::KEY_LEFTSHIFT);
    }
    backend.key(code, true)?;
    down.push(code);
    backend.key(code, false)?;
    down.retain(|&c| c != code);
    if shift {
        backend.key(keys::KEY_LEFTSHIFT, false)?;
        down.clear();
    }
    Ok(())
}

/// The compositor-specific backends in the order they are tried: Mutter's RemoteDesktop service answers fast when it
/// is missing, so it goes first
#[cfg(target_os = "linux")]
type ConnectFn = fn() -> Result<Box<dyn Backend>, String>;

#[cfg(target_os = "linux")]
const BACKENDS: [(&str, ConnectFn); 2] = [
    ("GNOME (Mutter)", libei::connect),
    ("KDE (KWin)", kwin::connect),
];

#[cfg(target_os = "linux")]
fn connect_to_compositor() -> Result<Box<dyn Backend>, String> {
    let mut failures = Vec::new();
    for (label, connect) in BACKENDS {
        match connect() {
            Ok(backend) => return Ok(backend),
            Err(e) => failures.push(format!("{label}: {e}")),
        }
    }
    Err(format!(
        "no way to inject input was found. {}",
        failures.join(". ")
    ))
}

/// Waits until the socket has data; false if the time is up
#[cfg(target_os = "linux")]
fn wait_readable(fd: std::os::fd::BorrowedFd<'_>, timeout: Duration) -> Result<bool, String> {
    wait_for(fd, rustix::event::PollFlags::IN, timeout)
}

/// Waits until the socket accepts data; false if the time is up
#[cfg(target_os = "linux")]
fn wait_writable(fd: std::os::fd::BorrowedFd<'_>, timeout: Duration) -> Result<bool, String> {
    wait_for(fd, rustix::event::PollFlags::OUT, timeout)
}

#[cfg(target_os = "linux")]
fn wait_for(
    fd: std::os::fd::BorrowedFd<'_>,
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

#[cfg(not(target_os = "linux"))]
fn connect_to_compositor() -> Result<Box<dyn Backend>, String> {
    Err("input injection needs a Linux desktop session".into())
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
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;

    type Log = Rc<RefCell<Vec<String>>>;

    #[derive(Clone, Default)]
    struct Behaviour {
        /// The 1-based number of the key call that fails, if any
        fail_key_call: Option<usize>,
        lose_connection: bool,
        layout: Option<String>,
        /// Counts the `flush` calls of all backends made from this behaviour
        flushes: Rc<Cell<usize>>,
    }

    struct Recorder {
        log: Log,
        behaviour: Behaviour,
        key_calls: usize,
    }

    impl Backend for Recorder {
        fn name(&self) -> &'static str {
            "recorder"
        }
        fn region(&self) -> (i32, i32, u32, u32) {
            (0, 0, 1280, 800)
        }
        fn layout(&self) -> Option<String> {
            self.behaviour.layout.clone()
        }
        fn pointer_move(&mut self, x: f64, y: f64) -> Result<(), BackendError> {
            self.log.borrow_mut().push(format!("move {x} {y}"));
            Ok(())
        }
        fn button(&mut self, code: u32, down: bool) -> Result<(), BackendError> {
            self.log
                .borrow_mut()
                .push(format!("button {code:#x} {down}"));
            Ok(())
        }
        fn key(&mut self, code: u32, down: bool) -> Result<(), BackendError> {
            self.key_calls += 1;
            if self.behaviour.fail_key_call == Some(self.key_calls) {
                return Err(if self.behaviour.lose_connection {
                    BackendError::Lost("gone".into())
                } else {
                    BackendError::Failed("paused".into())
                });
            }
            self.log.borrow_mut().push(format!("key {code} {down}"));
            Ok(())
        }
        fn flush(&mut self) -> Result<(), BackendError> {
            self.behaviour.flushes.set(self.behaviour.flushes.get() + 1);
            Ok(())
        }
    }

    fn input_with(behaviour: Behaviour) -> (Input, Log, Rc<Cell<usize>>) {
        let log = Log::default();
        let connects = Rc::new(Cell::new(0));
        let (shared, counter) = (log.clone(), connects.clone());
        let input = Input::with_connector(
            Box::new(move || {
                counter.set(counter.get() + 1);
                Ok(Box::new(Recorder {
                    log: shared.clone(),
                    behaviour: behaviour.clone(),
                    key_calls: 0,
                }) as Box<dyn Backend>)
            }),
            Duration::ZERO,
        );
        (input, log, connects)
    }

    fn input() -> (Input, Log) {
        let (input, log, _) = input_with(Behaviour::default());
        (input, log)
    }

    #[test]
    fn reports_the_backend_region_and_layout() {
        let (mut input, _, _) = input_with(Behaviour {
            layout: Some("us".into()),
            ..Behaviour::default()
        });
        let info = input.call("input.info", &Value::Null).ok().unwrap();
        assert_eq!(info["backend"], "recorder");
        assert_eq!(info["region"]["width"], 1280);
        assert_eq!(info["layout"], "us");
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
    fn reports_an_unknown_method_as_not_found() {
        let (mut input, _) = input();
        let result = input.call("input.scroll", &Value::Null);
        assert!(matches!(result, Err(InputError::MethodNotFound(m)) if m.contains("input.scroll")));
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
    fn limits_the_length_of_the_text() {
        let (mut input, log) = input();
        let text = "a".repeat(MAX_TYPE_CHARS + 1);
        let result = input.call("input.type", &json!({ "text": text }));
        assert!(matches!(result, Err(InputError::InvalidParams(m)) if m.contains("longer")));
        assert!(log.borrow().is_empty());
        let text = "a".repeat(MAX_TYPE_CHARS);
        assert!(input.call("input.type", &json!({ "text": text })).is_ok());
    }

    #[test]
    fn refuses_to_type_with_another_layout() {
        let (mut input, log, _) = input_with(Behaviour {
            layout: Some("fr".into()),
            ..Behaviour::default()
        });
        let result = input.call("input.type", &json!({"text": "a"}));
        assert!(matches!(result, Err(InputError::InvalidParams(m)) if m.contains("'fr'")));
        assert!(log.borrow().is_empty());
        // Key codes are layout independent
        assert!(input
            .call("input.key", &json!({"code": 30, "down": true}))
            .is_ok());
    }

    #[test]
    fn releases_held_keys_when_typing_fails() {
        // Shift down (1), key down (2), then the key up (3) fails
        let (mut input, log, _) = input_with(Behaviour {
            fail_key_call: Some(3),
            ..Behaviour::default()
        });
        let result = input.call("input.type", &json!({"text": "A"}));
        assert!(matches!(result, Err(InputError::Failed(_))));
        assert_eq!(
            *log.borrow(),
            [
                "key 42 true",
                "key 30 true",
                // the failed call is not logged; then the cleanup
                "key 42 false",
                "key 30 false"
            ]
        );
    }

    #[test]
    fn connects_again_after_the_connection_is_lost() {
        let (mut input, _, connects) = input_with(Behaviour {
            fail_key_call: Some(1),
            lose_connection: true,
            ..Behaviour::default()
        });
        assert!(input
            .call("input.key", &json!({"code": 30, "down": true}))
            .is_err());
        assert_eq!(connects.get(), 1);
        // The next call connects again, with a fresh backend
        assert!(input
            .call("input.key", &json!({"code": 30, "down": true}))
            .is_err());
        assert_eq!(connects.get(), 2);
    }

    #[test]
    fn does_not_retry_a_failed_connection_at_once() {
        let attempts = Rc::new(Cell::new(0));
        let counter = attempts.clone();
        let mut input = Input::with_connector(
            Box::new(move || {
                counter.set(counter.get() + 1);
                Err("no compositor".into())
            }),
            Duration::from_secs(3600),
        );
        for _ in 0..3 {
            let result = input.call("input.key", &json!({"code": 30, "down": true}));
            assert!(matches!(result, Err(InputError::Unavailable(m)) if m == "no compositor"));
        }
        assert_eq!(attempts.get(), 1);
    }

    #[test]
    fn retries_a_failed_connection_after_a_while() {
        let attempts = Rc::new(Cell::new(0));
        let counter = attempts.clone();
        let mut input = Input::with_connector(
            Box::new(move || {
                counter.set(counter.get() + 1);
                Err("no compositor".into())
            }),
            Duration::ZERO,
        );
        for _ in 0..3 {
            assert!(input
                .call("input.key", &json!({"code": 30, "down": true}))
                .is_err());
        }
        assert_eq!(attempts.get(), 3);
    }

    #[test]
    fn checks_the_pointer_position_against_the_screen_area() {
        let area = (0, 0, 1280, 800);
        assert!(ensure_inside(area, 0.0, 0.0).is_ok());
        assert!(ensure_inside(area, 1279.5, 799.5).is_ok());
        for (x, y) in [(-1.0, 5.0), (1280.0, 5.0), (5.0, 800.0), (1e300, 0.0)] {
            assert!(matches!(
                ensure_inside(area, x, y),
                Err(BackendError::Invalid(_))
            ));
        }
        // A monitor to the left of the origin has a negative position
        assert!(ensure_inside((-1920, 0, 1920, 1080), -100.0, 10.0).is_ok());
        assert!(ensure_inside((-1920, 0, 1920, 1080), 0.0, 10.0).is_err());
        assert!(ensure_inside((1920, 0, 1280, 800), 2000.0, 10.0).is_ok());
        assert!(matches!(
            ensure_inside((0, 0, 0, 0), 0.0, 0.0),
            Err(BackendError::Failed(_))
        ));
    }

    #[test]
    fn flushes_the_backend_after_every_operation_even_a_failed_one() {
        let flushes = Rc::new(Cell::new(0));
        let (mut input, _, _) = input_with(Behaviour {
            fail_key_call: Some(2),
            flushes: flushes.clone(),
            ..Behaviour::default()
        });
        assert!(input
            .call("input.button", &json!({"button": 0, "down": true}))
            .is_ok());
        assert_eq!(flushes.get(), 1);
        assert!(input.call("input.type", &json!({"text": "ab"})).is_err());
        assert_eq!(flushes.get(), 2);
    }

    #[test]
    fn presses_a_character_with_shift_only_when_it_needs_it() {
        let (mut input, log) = input();
        let key = |input: &mut Input, c: &str, down: bool| {
            assert!(input
                .call("input.key", &json!({"char": c, "down": down}))
                .is_ok());
        };
        key(&mut input, "a", true);
        key(&mut input, "a", false);
        key(&mut input, "A", true);
        key(&mut input, "A", false);
        assert_eq!(
            *log.borrow(),
            [
                "key 30 true",
                "key 30 false",
                "key 42 true",
                "key 30 true",
                "key 30 false",
                "key 42 false"
            ]
        );
    }

    #[test]
    fn does_not_press_shift_again_when_the_caller_holds_it() {
        let (mut input, log) = input();
        for params in [
            json!({"code": 42, "down": true}),
            json!({"char": "A", "down": true}),
            json!({"char": "A", "down": false}),
        ] {
            assert!(input.call("input.key", &params).is_ok());
        }
        assert_eq!(
            *log.borrow(),
            ["key 42 true", "key 30 true", "key 30 false"]
        );
    }

    #[test]
    fn releases_the_held_keys_in_reverse_order() {
        let (mut input, log) = input();
        for params in [
            json!({"code": 29, "down": true}),
            json!({"char": "a", "down": true}),
        ] {
            assert!(input.call("input.key", &params).is_ok());
        }
        assert!(input.call("input.release", &Value::Null).is_ok());
        assert_eq!(
            *log.borrow(),
            ["key 29 true", "key 30 true", "key 30 false", "key 29 false"]
        );
        // Nothing is left to release
        assert!(input.call("input.release", &Value::Null).is_ok());
        assert_eq!(log.borrow().len(), 4);
    }

    #[test]
    fn needs_exactly_one_of_code_and_char() {
        let (mut input, log) = input();
        for params in [
            json!({"down": true}),
            json!({"code": 30, "char": "a", "down": true}),
            json!({"char": "ab", "down": true}),
            json!({"char": "", "down": true}),
            json!({"char": "é", "down": true}),
        ] {
            let result = input.call("input.key", &params);
            assert!(
                matches!(result, Err(InputError::InvalidParams(_))),
                "{params}"
            );
        }
        assert!(log.borrow().is_empty());
    }

    #[test]
    fn ignores_a_release_of_a_key_that_is_not_held_and_a_repeated_press() {
        let (mut input, log) = input();
        for params in [
            json!({"code": 30, "down": false}),
            json!({"code": 30, "down": true}),
            json!({"code": 30, "down": true}),
            json!({"code": 42, "down": false}),
            json!({"code": 30, "down": false}),
            json!({"code": 30, "down": false}),
        ] {
            assert!(input.call("input.key", &params).is_ok());
        }
        assert_eq!(*log.borrow(), ["key 30 true", "key 30 false"]);
    }

    #[test]
    fn does_not_connect_to_release_nothing() {
        let (mut input, _, connects) = input_with(Behaviour::default());
        assert!(input.call("input.release", &Value::Null).is_ok());
        assert_eq!(connects.get(), 0);
        // After a connection, with no key held, it still has nothing to do
        assert!(input
            .call("input.button", &json!({"button": 0, "down": true}))
            .is_ok());
        assert!(input.call("input.release", &Value::Null).is_ok());
        assert_eq!(connects.get(), 1);
    }

    #[test]
    fn types_with_the_shift_that_the_caller_holds() {
        let (mut input, log) = input();
        assert!(input
            .call("input.key", &json!({"code": 42, "down": true}))
            .is_ok());
        assert!(input.call("input.type", &json!({"text": "aB"})).is_ok());
        assert_eq!(
            *log.borrow(),
            [
                "key 42 true",
                "key 30 true",
                "key 30 false",
                "key 48 true",
                "key 48 false"
            ]
        );
    }

    #[test]
    fn reports_whether_a_key_changed() {
        let (mut input, _) = input();
        let changed = |input: &mut Input, params: Value| {
            input.call("input.key", &params).ok().unwrap()["changed"]
                .as_bool()
                .unwrap()
        };
        assert!(changed(&mut input, json!({"char": "a", "down": true})));
        assert!(!changed(&mut input, json!({"char": "a", "down": true})));
        assert!(changed(&mut input, json!({"char": "a", "down": false})));
        assert!(!changed(&mut input, json!({"code": 30, "down": false})));
    }

    #[test]
    fn presses_no_shift_for_a_character_that_is_already_held() {
        let (mut input, log) = input();
        for params in [
            json!({"char": "a", "down": true}),
            json!({"char": "A", "down": true}),
        ] {
            assert!(input.call("input.key", &params).is_ok());
        }
        assert_eq!(*log.borrow(), ["key 30 true"]);
    }
}
