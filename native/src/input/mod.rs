//! The `input.*` methods: pointer and keyboard input that the compositor injects as if a person did it.

#[cfg(target_os = "linux")]
mod fake_input;
#[cfg(target_os = "linux")]
mod keymap;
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

/// Which characters a backend types by their keysym, beyond the keys that the US layout has
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub enum Unicode {
    /// Only the US layout, by key codes
    #[default]
    None,
    /// Only the characters on the keyboard layout of the session
    Layout,
    /// Any character
    Any,
}

impl Unicode {
    fn name(self) -> &'static str {
        match self {
            Unicode::None => "none",
            Unicode::Layout => "layout",
            Unicode::Any => "any",
        }
    }
}

/// A rectangle on the screen: x, y, width, height
pub type Area = (i32, i32, u32, u32);

/// A compositor-specific way to inject input
pub trait Backend {
    fn name(&self) -> &'static str;
    /// The logical areas of the individual monitors: x, y, width, height. These are where the pointer can be
    fn areas(&self) -> Vec<Area>;
    /// The bounding box of the areas, which can hold positions that no monitor shows
    fn region(&self) -> Area {
        bounding_box(&self.areas())
    }
    /// The keyboard layout of the session, e.g. `us`, if the compositor tells it
    fn layout(&self) -> Option<String>;
    fn pointer_move(&mut self, x: f64, y: f64) -> Result<(), BackendError>;
    /// `code` is a Linux evdev button code, e.g. 0x110 for the left button
    fn button(&mut self, code: u32, down: bool) -> Result<(), BackendError>;
    /// Scrolls the window under the pointer by smooth (pixel) deltas; positive is right and down
    fn scroll(&mut self, dx: f64, dy: f64) -> Result<(), BackendError>;
    /// `code` is a Linux evdev key code
    fn key(&mut self, code: u32, down: bool) -> Result<(), BackendError>;
    /// Called after every operation; a backend that queues requests sends and confirms them here
    fn flush(&mut self) -> Result<(), BackendError> {
        Ok(())
    }
    /// The way to type by keysym, if the backend has one
    fn get_keysyms(&self) -> Option<&dyn Keysyms> {
        None
    }
    /// The same, to type with
    fn get_keysyms_mut(&mut self) -> Option<&mut dyn Keysyms> {
        None
    }
}

/// Typing by keysym, for the characters that the US layout has no key for. A text is typed as `prepare_keysyms`,
/// `keysym` for each character, `finish_keysyms`, which are meant to be implemented together.
pub trait Keysyms {
    /// Which characters `keysym` can type
    fn unicode(&self) -> Unicode;
    /// Whether `keysym` can type the character
    fn can_keysym(&self, c: char) -> bool;
    /// Why only the characters of the layout can be typed, if that is the case, for the error message
    fn layout_only_reason(&self) -> Option<String> {
        None
    }
    /// Whether `keysym` leaves the keys that are held alone: a character without a key of the layout does not
    fn keysym_keeps_held(&self, c: char) -> bool;
    /// Whether the character takes one of the keys that `prepare_keysyms` gives out
    fn needs_key(&self, _c: char) -> bool {
        true
    }
    /// The most distinct characters, which need a key, that one `prepare_keysyms` takes
    fn keysym_batch(&self) -> usize {
        usize::MAX
    }
    /// Whether key codes and keysyms can follow one another in order; if not, a text with a keysym is typed with
    /// keysyms only
    fn mixes_codes_and_keysyms(&self) -> bool {
        true
    }
    /// Makes the characters ready for `keysym`, e.g. by giving them keys; `finish_keysyms` undoes it
    fn prepare_keysyms(&mut self, chars: &[char]) -> Result<(), BackendError>;
    /// Presses and releases the key of the character
    fn keysym(&mut self, c: char) -> Result<(), BackendError>;
    /// Undoes `prepare_keysyms`; it is called after every prepare, also after a failed one or a failed typing
    fn finish_keysyms(&mut self) -> Result<(), BackendError>;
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

/// The keys and buttons that `input.key` and `input.button` hold, so that `input.release` can let them go
#[derive(Default)]
struct KeyState {
    held: Vec<u32>,
    /// Pressed pointer buttons, as evdev codes, in the order of pressing
    buttons: Vec<u32>,
    /// Keys whose Shift was pressed for them, not by the caller
    auto_shift: Vec<u32>,
    /// Characters that `input.key` pressed by keysym: they are typed at the press, and only remembered until the release
    typed: Vec<char>,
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

    /// Returns whether the button changed its state; a repeated press or a release of a button that is up does nothing
    fn press_button(
        &mut self,
        backend: &mut dyn Backend,
        code: u32,
        down: bool,
    ) -> Result<bool, BackendError> {
        if self.buttons.contains(&code) == down {
            return Ok(false);
        }
        backend.button(code, down)?;
        self.buttons.retain(|&c| c != code);
        if down {
            self.buttons.push(code);
        }
        Ok(true)
    }

    fn press_char(
        &mut self,
        backend: &mut dyn Backend,
        c: char,
        down: bool,
    ) -> Result<bool, BackendError> {
        let (code, shift) = match route(backend, c)? {
            Route::Code(code, shift) => (code, shift),
            Route::Keysym => return self.press_keysym(backend, c, down),
        };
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

    /// A character without a key of the layout is typed at its press; the release only ends it
    fn press_keysym(
        &mut self,
        backend: &mut dyn Backend,
        c: char,
        down: bool,
    ) -> Result<bool, BackendError> {
        if self.typed.contains(&c) == down {
            return Ok(false);
        }
        if down {
            let steps = [Step::Keysym(c)];
            ensure_nothing_held(backend, &steps, &self.held)?;
            type_steps(backend, &steps, false)?;
            self.typed.push(c);
        } else {
            self.typed.retain(|&t| t != c);
        }
        Ok(true)
    }

    /// Releases every held button, then every held key, the last pressed first; reports the first failure after
    /// trying all
    fn release_all(&mut self, backend: &mut dyn Backend) -> Result<(), BackendError> {
        let mut first_error = None;
        for code in std::mem::take(&mut self.buttons).into_iter().rev() {
            if let Err(e) = backend.button(code, false) {
                first_error.get_or_insert(e);
            }
        }
        for code in std::mem::take(&mut self.held).into_iter().rev() {
            if let Err(e) = backend.key(code, false) {
                first_error.get_or_insert(e);
            }
        }
        self.auto_shift.clear();
        self.typed.clear();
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
struct ScrollParams {
    /// Pixels to the right
    dx: f64,
    /// Pixels down
    dy: f64,
}

/// The most that one `input.scroll` request scrolls on an axis, in pixels; the driver sends a longer scroll in parts
const MAX_SCROLL: f64 = 100_000.0;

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
            "input.info" => self.handle_info(),
            "input.pointerMove" => self.handle_pointer_move(params),
            "input.button" => self.handle_button(params),
            "input.scroll" => self.handle_scroll(params),
            "input.key" => self.handle_key(params),
            "input.release" => self.handle_release(),
            "input.type" => self.handle_type(params),
            other => Err(InputError::MethodNotFound(format!(
                "method '{other}' is not implemented"
            ))),
        }
    }

    fn handle_info(&mut self) -> Result<Value, InputError> {
        self.run(|backend, _| {
            let (x, y, width, height) = backend.region();
            Ok(json!({
                "backend": backend.name(),
                "region": {"x": x, "y": y, "width": width, "height": height},
                "layout": backend.layout(),
                "unicode": backend.unicode().name(),
            }))
        })
    }

    fn handle_pointer_move(&mut self, params: &Value) -> Result<Value, InputError> {
        let p: MoveParams = parse(params)?;
        if !(p.x.is_finite() && p.y.is_finite()) {
            return Err(InputError::InvalidParams("x and y must be finite".into()));
        }
        self.run(|backend, _| backend.pointer_move(p.x, p.y).map(|()| json!({})))
    }

    fn handle_button(&mut self, params: &Value) -> Result<Value, InputError> {
        let p: ButtonParams = parse(params)?;
        let code = *BUTTONS.get(p.button as usize).ok_or_else(|| {
            InputError::InvalidParams(format!("unknown button {}; use 0 to 4", p.button))
        })?;
        self.run(|backend, state| {
            state
                .press_button(backend, code, p.down)
                .map(|changed| json!({ "changed": changed }))
        })
    }

    fn handle_scroll(&mut self, params: &Value) -> Result<Value, InputError> {
        let p: ScrollParams = parse(params)?;
        if !(p.dx.is_finite() && p.dy.is_finite()) {
            return Err(InputError::InvalidParams("dx and dy must be finite".into()));
        }
        if p.dx.abs() > MAX_SCROLL || p.dy.abs() > MAX_SCROLL {
            return Err(InputError::InvalidParams(format!(
                "dx and dy must be at most {MAX_SCROLL} pixels"
            )));
        }
        self.run(|backend, _| backend.scroll(p.dx, p.dy).map(|()| json!({})))
    }

    fn handle_key(&mut self, params: &Value) -> Result<Value, InputError> {
        let p: KeyParams = parse(params)?;
        let key = parse_key(&p)?;
        self.run(|backend, keys| {
            match key {
                Key::Code(code) => keys.press(backend, code, p.down),
                Key::Char(c) => keys.press_char(backend, c, p.down),
            }
            .map(|changed| json!({ "changed": changed }))
        })
    }

    fn handle_release(&mut self) -> Result<Value, InputError> {
        // Nothing to release without a connection or held keys and buttons, so do not connect for it
        if self.backend.is_none() || (self.keys.held.is_empty() && self.keys.buttons.is_empty()) {
            self.keys.typed.clear();
            return Ok(json!({}));
        }
        self.run(|backend, keys| keys.release_all(backend).map(|()| json!({})))
    }

    fn handle_type(&mut self, params: &Value) -> Result<Value, InputError> {
        let p: TypeParams = parse(params)?;
        if p.text.chars().count() > MAX_TYPE_CHARS {
            return Err(InputError::InvalidParams(format!(
                "the text is longer than {MAX_TYPE_CHARS} characters; type it in parts"
            )));
        }
        self.run(|backend, state| {
            let steps = plan_text(backend, &p.text)?;
            ensure_nothing_held(backend, &steps, &state.held)?;
            let shift_held = state.held.contains(&keys::KEY_LEFTSHIFT);
            type_steps(backend, &steps, shift_held).map(|()| json!({}))
        })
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

/// An area that a monitor can have: the compositor can report an empty one
fn has_size(&(_, _, width, height): &Area) -> bool {
    width > 0 && height > 0
}

/// The smallest area that holds all of the areas that have a size; empty if there are none
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn bounding_box(areas: &[Area]) -> Area {
    let areas: Vec<Area> = areas.iter().copied().filter(has_size).collect();
    let edges = |&(x, y, w, h): &Area| {
        (
            i64::from(x),
            i64::from(y),
            i64::from(x) + i64::from(w),
            i64::from(y) + i64::from(h),
        )
    };
    let Some(first) = areas.first().map(edges) else {
        return (0, 0, 0, 0);
    };
    let (x0, y0, x1, y1) = areas.iter().map(edges).fold(first, |a, b| {
        (a.0.min(b.0), a.1.min(b.1), a.2.max(b.2), a.3.max(b.3))
    });
    let clamp = |v: i64| i32::try_from(v).unwrap_or(if v < 0 { i32::MIN } else { i32::MAX });
    (
        clamp(x0),
        clamp(y0),
        u32::try_from(x1 - x0).unwrap_or(u32::MAX),
        u32::try_from(y1 - y0).unwrap_or(u32::MAX),
    )
}

/// Checks that a pointer position is on one of the screen areas; a compositor moves a pointer that is on none of
/// them, such as in the gap beside a smaller monitor, somewhere else, so the click would land elsewhere
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn ensure_inside(areas: &[Area], x: f64, y: f64) -> Result<(), BackendError> {
    let areas: Vec<&Area> = areas.iter().filter(|a| has_size(a)).collect();
    if areas.is_empty() {
        return Err(BackendError::Failed(
            "the pointer has no screen area".into(),
        ));
    }
    let inside = |&&(x0, y0, width, height): &&Area| {
        let (left, top) = (f64::from(x0), f64::from(y0));
        x >= left && x < left + f64::from(width) && y >= top && y < top + f64::from(height)
    };
    if areas.iter().any(inside) {
        return Ok(());
    }
    let list = areas
        .iter()
        .map(|(x0, y0, w, h)| format!("({x0}, {y0}, {w}x{h})"))
        .collect::<Vec<_>>()
        .join(", ");
    Err(BackendError::Invalid(format!(
        "the position ({x}, {y}) is outside the screen area: {list}"
    )))
}

/// The keysym typing of a backend, which is none for a backend without it
impl dyn Backend + '_ {
    fn unicode(&self) -> Unicode {
        self.get_keysyms().map_or(Unicode::None, |k| k.unicode())
    }
    fn can_keysym(&self, c: char) -> bool {
        self.get_keysyms().is_some_and(|k| k.can_keysym(c))
    }
    fn keysym_keeps_held(&self, c: char) -> bool {
        self.get_keysyms().is_some_and(|k| k.keysym_keeps_held(c))
    }
    fn needs_key(&self, c: char) -> bool {
        self.get_keysyms().is_none_or(|k| k.needs_key(c))
    }
    fn keysym_batch(&self) -> usize {
        self.get_keysyms().map_or(usize::MAX, |k| k.keysym_batch())
    }
    fn mixes_codes_and_keysyms(&self) -> bool {
        self.get_keysyms()
            .is_none_or(|k| k.mixes_codes_and_keysyms())
    }
    fn prepare_keysyms(&mut self, chars: &[char]) -> Result<(), BackendError> {
        self.get_keysyms_mut()
            .map_or(Ok(()), |k| k.prepare_keysyms(chars))
    }
    fn keysym(&mut self, c: char) -> Result<(), BackendError> {
        match self.get_keysyms_mut() {
            Some(k) => k.keysym(c),
            None => Err(BackendError::Failed(
                "the backend cannot type by keysym".into(),
            )),
        }
    }
    fn finish_keysyms(&mut self) -> Result<(), BackendError> {
        self.get_keysyms_mut()
            .map_or(Ok(()), |k| k.finish_keysyms())
    }
}

/// What `input.key` presses
enum Key {
    Code(u32),
    Char(char),
}

/// How a character is typed
enum Route {
    /// The key of the US layout, with Shift if needed
    Code(u32, bool),
    Keysym,
}

/// One thing that `input.type` does
enum Step {
    Code(char, u32, bool),
    Keysym(char),
}

/// Chooses between the key of the US layout and the keysym; key codes are only right when the layout is the US one
fn route(backend: &dyn Backend, c: char) -> Result<Route, BackendError> {
    let us = backend.layout().is_none_or(|l| l == US_LAYOUT);
    if let Some((code, shift)) = keys::key_for_char(c).filter(|_| us) {
        return Ok(Route::Code(code, shift));
    }
    if backend.can_keysym(c) {
        return Ok(Route::Keysym);
    }
    Err(BackendError::Invalid(match (backend.unicode(), backend.layout()) {
        (Unicode::None, Some(layout)) if layout != US_LAYOUT => format!(
            "cannot type {c:?}: the keyboard layout is '{layout}' and characters are supported only on 'us'; send key codes with input.key"
        ),
        (Unicode::None, _) => format!(
            "cannot type {c:?}: only characters of the US keyboard layout are supported by this compositor"
        ),
        (Unicode::Layout, layout) => format!(
            "cannot type {c:?}: it is not on the keyboard layout{} and this compositor types only those{}",
            layout.map_or(String::new(), |l| format!(" '{l}'")),
            backend
                .get_keysyms()
                .and_then(|k| k.layout_only_reason())
                .map_or(String::new(), |r| format!(" ({r})"))
        ),
        (Unicode::Any, _) => format!("cannot type {c:?}: it has no keysym"),
    }))
}

/// Resolves every character first, so that an unreachable one types nothing
fn plan_text(backend: &dyn Backend, text: &str) -> Result<Vec<Step>, BackendError> {
    let mut steps = Vec::with_capacity(text.len());
    for c in text.chars() {
        steps.push(match route(backend, c)? {
            Route::Code(code, shift) => Step::Code(c, code, shift),
            Route::Keysym => Step::Keysym(c),
        });
    }
    // A backend that cannot order codes after keysyms types the whole text by keysym
    let has_keysym = steps.iter().any(|s| matches!(s, Step::Keysym(_)));
    if has_keysym && !backend.mixes_codes_and_keysyms() {
        for step in &mut steps {
            if let Step::Code(c, ..) = step {
                if !backend.can_keysym(*c) {
                    return Err(BackendError::Invalid(format!(
                        "cannot type {c:?} together with characters beyond the keyboard layout: it has no keysym"
                    )));
                }
                *step = Step::Keysym(*c);
            }
        }
    }
    Ok(steps)
}

/// A keysym cannot follow a held key if it would drop it (a character without a key of the layout does: the keymap
/// changes or the key is made up), or if the held key goes by another channel and the order is not kept
fn ensure_nothing_held(
    backend: &dyn Backend,
    steps: &[Step],
    held: &[u32],
) -> Result<(), BackendError> {
    let keysyms = || {
        steps.iter().filter_map(|step| match step {
            Step::Keysym(c) => Some(*c),
            Step::Code(..) => None,
        })
    };
    let drops = keysyms().any(|c| !backend.keysym_keeps_held(c));
    let unordered = !backend.mixes_codes_and_keysyms() && keysyms().next().is_some();
    if (drops || unordered) && !held.is_empty() {
        return Err(BackendError::Invalid(
            "release the held keys first: typing by keysym would drop them or come before them"
                .into(),
        ));
    }
    Ok(())
}

/// Types the steps; a Shift that the caller holds is left alone, so a text can follow a held modifier
fn type_steps(
    backend: &mut dyn Backend,
    steps: &[Step],
    shift_held: bool,
) -> Result<(), BackendError> {
    let batch = backend.keysym_batch().max(1);
    let mut rest = steps;
    while !rest.is_empty() {
        // A chunk ends before the character that would exceed the keys that one keymap can add
        let mut distinct: Vec<char> = Vec::new();
        let mut len = 0;
        for step in rest {
            if let Step::Keysym(c) = step {
                if backend.needs_key(*c) && !distinct.contains(c) {
                    if distinct.len() == batch {
                        break;
                    }
                    distinct.push(*c);
                }
            }
            len += 1;
        }
        let (chunk, tail) = rest.split_at(len);
        rest = tail;
        type_chunk(backend, chunk, &distinct, shift_held)?;
    }
    Ok(())
}

fn type_chunk(
    backend: &mut dyn Backend,
    chunk: &[Step],
    distinct: &[char],
    shift_held: bool,
) -> Result<(), BackendError> {
    let prepared = if distinct.is_empty() {
        Ok(())
    } else {
        backend.prepare_keysyms(distinct)
    };
    let typed = prepared.and_then(|()| {
        chunk.iter().try_for_each(|step| match *step {
            Step::Code(_, code, shift) => type_code(backend, code, shift && !shift_held),
            Step::Keysym(c) => backend.keysym(c),
        })
    });
    // Undo the preparation also after a failure; the failure of the typing is the one to report
    let finished = if distinct.is_empty() {
        Ok(())
    } else {
        backend.finish_keysyms()
    };
    typed.and(finished)
}

/// Taps a key, with Shift if needed; a failure does not leave Shift or the key held for the input that follows
fn type_code(backend: &mut dyn Backend, code: u32, shift: bool) -> Result<(), BackendError> {
    let mut down = Vec::new();
    tap(backend, code, shift, &mut down).inspect_err(|_| {
        for held in &down {
            let _ = backend.key(*held, false);
        }
    })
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
pub(crate) fn wait_readable(
    fd: std::os::fd::BorrowedFd<'_>,
    timeout: Duration,
) -> Result<bool, String> {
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

/// The key of an `input.key` request: exactly one of a code and a single character
fn parse_key(p: &KeyParams) -> Result<Key, InputError> {
    let mut chars = p.char.iter().flat_map(|c| c.chars());
    match (p.code, chars.next(), chars.next()) {
        (Some(code), None, _) => Ok(Key::Code(code)),
        (None, Some(c), None) => Ok(Key::Char(c)),
        _ => Err(InputError::InvalidParams(
            "give either code or a single char".into(),
        )),
    }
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
        unicode: Unicode,
        /// With `Unicode::Layout`, the characters that the layout has beyond the US ones
        layout_chars: String,
        /// The distinct characters that one keymap takes; 0 for no limit
        batch: usize,
        /// A backend that cannot order key codes after keysyms
        no_mix: bool,
        fail_keysym: bool,
        fail_prepare: bool,
        /// With a value, the only characters that need a key
        needs_key_chars: String,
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
        fn areas(&self) -> Vec<Area> {
            vec![(0, 0, 1280, 800)]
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
        fn scroll(&mut self, dx: f64, dy: f64) -> Result<(), BackendError> {
            self.log.borrow_mut().push(format!("scroll {dx} {dy}"));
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
        fn get_keysyms(&self) -> Option<&dyn Keysyms> {
            Some(self)
        }
        fn get_keysyms_mut(&mut self) -> Option<&mut dyn Keysyms> {
            Some(self)
        }
    }

    impl Keysyms for Recorder {
        fn unicode(&self) -> Unicode {
            self.behaviour.unicode
        }
        fn can_keysym(&self, c: char) -> bool {
            match self.behaviour.unicode {
                Unicode::None => false,
                Unicode::Layout => self.behaviour.layout_chars.contains(c),
                Unicode::Any => true,
            }
        }
        fn keysym_keeps_held(&self, c: char) -> bool {
            self.behaviour.layout_chars.contains(c)
        }
        fn keysym_batch(&self) -> usize {
            match self.behaviour.batch {
                0 => usize::MAX,
                batch => batch,
            }
        }
        fn mixes_codes_and_keysyms(&self) -> bool {
            !self.behaviour.no_mix
        }
        fn needs_key(&self, c: char) -> bool {
            self.behaviour.needs_key_chars.is_empty() || self.behaviour.needs_key_chars.contains(c)
        }
        fn prepare_keysyms(&mut self, chars: &[char]) -> Result<(), BackendError> {
            if self.behaviour.fail_prepare {
                return Err(BackendError::Failed("no keymap".into()));
            }
            let chars: String = chars.iter().collect();
            self.log.borrow_mut().push(format!("prepare {chars}"));
            Ok(())
        }
        fn keysym(&mut self, c: char) -> Result<(), BackendError> {
            if self.behaviour.fail_keysym {
                return Err(BackendError::Failed("no keysym".into()));
            }
            self.log.borrow_mut().push(format!("sym {c}"));
            Ok(())
        }
        fn finish_keysyms(&mut self) -> Result<(), BackendError> {
            self.log.borrow_mut().push("finish".into());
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
    fn scrolls_by_pixels() {
        let (mut input, log) = input();
        assert!(input
            .call("input.scroll", &json!({"dx": 0, "dy": -12.5}))
            .is_ok());
        assert_eq!(*log.borrow(), ["scroll 0 -12.5"]);
    }

    #[test]
    fn refuses_a_scroll_that_is_too_long_or_malformed() {
        let (mut input, log) = input();
        for params in [
            json!({"dx": 0, "dy": 100001}),
            json!({"dx": -100001, "dy": 0}),
            json!({"dy": 5}),
            json!({"dx": 0, "dy": 5, "dz": 1}),
        ] {
            let result = input.call("input.scroll", &params);
            assert!(
                matches!(result, Err(InputError::InvalidParams(_))),
                "{params}"
            );
        }
        assert!(log.borrow().is_empty());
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
        let result = input.call("input.drag", &Value::Null);
        assert!(matches!(result, Err(InputError::MethodNotFound(m)) if m.contains("input.drag")));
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
        let area = [(0, 0, 1280, 800)];
        assert!(ensure_inside(&area, 0.0, 0.0).is_ok());
        assert!(ensure_inside(&area, 1279.5, 799.5).is_ok());
        for (x, y) in [(-1.0, 5.0), (1280.0, 5.0), (5.0, 800.0), (1e300, 0.0)] {
            assert!(matches!(
                ensure_inside(&area, x, y),
                Err(BackendError::Invalid(_))
            ));
        }
        // A monitor to the left of the origin has a negative position
        assert!(ensure_inside(&[(-1920, 0, 1920, 1080)], -100.0, 10.0).is_ok());
        assert!(ensure_inside(&[(-1920, 0, 1920, 1080)], 0.0, 10.0).is_err());
        assert!(ensure_inside(&[(1920, 0, 1280, 800)], 2000.0, 10.0).is_ok());
        assert!(matches!(
            ensure_inside(&[(0, 0, 0, 0)], 0.0, 0.0),
            Err(BackendError::Failed(_))
        ));
        assert!(matches!(
            ensure_inside(&[], 0.0, 0.0),
            Err(BackendError::Failed(_))
        ));
    }

    #[test]
    fn refuses_a_position_in_the_gap_between_monitors() {
        // A large monitor, and a smaller one beside it: the area below the small one is on no monitor
        let areas = [(0, 0, 2048, 1152), (2048, 0, 1280, 720)];
        assert_eq!(bounding_box(&areas), (0, 0, 3328, 1152));
        assert!(ensure_inside(&areas, 2047.0, 1151.0).is_ok());
        assert!(ensure_inside(&areas, 3000.0, 719.0).is_ok());
        assert!(matches!(
            ensure_inside(&areas, 3000.0, 1000.0),
            Err(BackendError::Invalid(_))
        ));
        assert!(matches!(
            ensure_inside(&areas, 2048.0, 720.0),
            Err(BackendError::Invalid(_))
        ));
        // Monitors that touch at a corner only, or one above the other
        assert_eq!(
            bounding_box(&[(0, 0, 100, 100), (-100, -100, 100, 100)]),
            (-100, -100, 200, 200)
        );
        assert_eq!(bounding_box(&[]), (0, 0, 0, 0));
        // An output without a size is on no monitor, so it does not widen the region either
        assert_eq!(
            bounding_box(&[(0, 0, 100, 100), (5000, 5000, 0, 0)]),
            (0, 0, 100, 100)
        );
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
    fn ignores_a_repeated_press_and_a_stray_release_of_a_button() {
        let (mut input, log) = input();
        let mut changed = vec![];
        for down in [false, true, true, false, false] {
            let result = input
                .call("input.button", &json!({"button": 0, "down": down}))
                .ok()
                .unwrap();
            changed.push(result["changed"].as_bool().unwrap());
        }
        assert_eq!(changed, [false, true, false, true, false]);
        assert_eq!(*log.borrow(), ["button 0x110 true", "button 0x110 false"]);
    }

    #[test]
    fn releases_the_held_buttons_before_the_keys() {
        let (mut input, log) = input();
        for (method, params) in [
            ("input.key", json!({"code": 29, "down": true})),
            ("input.button", json!({"button": 0, "down": true})),
            ("input.button", json!({"button": 2, "down": true})),
        ] {
            assert!(input.call(method, &params).is_ok());
        }
        log.borrow_mut().clear();
        assert!(input.call("input.release", &Value::Null).is_ok());
        assert_eq!(
            *log.borrow(),
            ["button 0x111 false", "button 0x110 false", "key 29 false"]
        );
        log.borrow_mut().clear();
        assert!(input.call("input.release", &Value::Null).is_ok());
        assert!(log.borrow().is_empty());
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

    fn any_unicode() -> Behaviour {
        Behaviour {
            unicode: Unicode::Any,
            ..Behaviour::default()
        }
    }

    fn type_text(input: &mut Input, text: &str) -> Result<Value, InputError> {
        input.call("input.type", &json!({ "text": text }))
    }

    #[test]
    fn types_the_characters_beyond_the_us_layout_by_keysym() {
        let (mut input, log, _) = input_with(any_unicode());
        assert!(type_text(&mut input, "aé日b").is_ok());
        assert_eq!(
            *log.borrow(),
            [
                "prepare é日",
                "key 30 true",
                "key 30 false",
                "sym é",
                "sym 日",
                "key 48 true",
                "key 48 false",
                "finish"
            ]
        );
    }

    #[test]
    fn types_a_text_of_the_us_layout_without_a_keymap_change() {
        let (mut input, log, _) = input_with(any_unicode());
        assert!(type_text(&mut input, "a").is_ok());
        assert_eq!(*log.borrow(), ["key 30 true", "key 30 false"]);
    }

    #[test]
    fn types_everything_by_keysym_when_codes_cannot_follow_keysyms() {
        let (mut input, log, _) = input_with(Behaviour {
            no_mix: true,
            ..any_unicode()
        });
        assert!(type_text(&mut input, "aé").is_ok());
        assert_eq!(*log.borrow(), ["prepare aé", "sym a", "sym é", "finish"]);
        log.borrow_mut().clear();
        // Without a keysym character the key codes stay
        assert!(type_text(&mut input, "a").is_ok());
        assert_eq!(*log.borrow(), ["key 30 true", "key 30 false"]);
    }

    #[test]
    fn splits_the_text_when_a_keymap_takes_fewer_characters() {
        let (mut input, log, _) = input_with(Behaviour {
            batch: 2,
            ..any_unicode()
        });
        assert!(type_text(&mut input, "éжé日").is_ok());
        assert_eq!(
            *log.borrow(),
            [
                "prepare éж",
                "sym é",
                "sym ж",
                "sym é",
                "finish",
                "prepare 日",
                "sym 日",
                "finish"
            ]
        );
    }

    #[test]
    fn types_with_keysyms_when_the_layout_is_not_the_us_one() {
        let (mut input, log, _) = input_with(Behaviour {
            layout: Some("fr".into()),
            ..any_unicode()
        });
        assert!(type_text(&mut input, "a").is_ok());
        assert_eq!(*log.borrow(), ["prepare a", "sym a", "finish"]);
    }

    #[test]
    fn types_nothing_when_the_layout_lacks_a_character() {
        let (mut input, log, _) = input_with(Behaviour {
            unicode: Unicode::Layout,
            layout_chars: "é".into(),
            ..Behaviour::default()
        });
        let result = type_text(&mut input, "aш");
        assert!(
            matches!(result, Err(InputError::InvalidParams(m)) if m.contains('ш') && m.contains("layout"))
        );
        assert!(log.borrow().is_empty());
        assert!(type_text(&mut input, "aé").is_ok());
    }

    #[test]
    fn finishes_the_keysyms_when_typing_fails() {
        let (mut input, log, _) = input_with(Behaviour {
            fail_keysym: true,
            ..any_unicode()
        });
        assert!(matches!(
            type_text(&mut input, "é"),
            Err(InputError::Failed(m)) if m == "no keysym"
        ));
        assert_eq!(*log.borrow(), ["prepare é", "finish"]);
    }

    #[test]
    fn refuses_a_keysym_character_while_a_key_is_held() {
        let (mut input, log, _) = input_with(any_unicode());
        assert!(input
            .call("input.key", &json!({"code": 29, "down": true}))
            .is_ok());
        let result = type_text(&mut input, "é");
        assert!(matches!(result, Err(InputError::InvalidParams(m)) if m.contains("held")));
        // A text of the US layout is typed as before
        assert!(type_text(&mut input, "a").is_ok());
        assert_eq!(
            *log.borrow(),
            ["key 29 true", "key 30 true", "key 30 false"]
        );
    }

    #[test]
    fn refuses_a_keysym_after_a_held_key_when_the_order_is_not_kept() {
        let (mut input, log, _) = input_with(Behaviour {
            layout: Some("fr".into()),
            layout_chars: "a".into(),
            no_mix: true,
            ..any_unicode()
        });
        assert!(input
            .call("input.key", &json!({"code": 29, "down": true}))
            .is_ok());
        for result in [
            input.call("input.key", &json!({"char": "a", "down": true})),
            type_text(&mut input, "a"),
        ] {
            assert!(matches!(result, Err(InputError::InvalidParams(m)) if m.contains("held")));
        }
        assert_eq!(*log.borrow(), ["key 29 true"]);
    }

    #[test]
    fn types_nothing_when_a_key_code_character_cannot_move_to_keysyms() {
        let (mut input, log, _) = input_with(Behaviour {
            no_mix: true,
            unicode: Unicode::Layout,
            layout_chars: "é".into(),
            ..Behaviour::default()
        });
        // The tab has no keysym on this backend, but a keysym character is in the text
        let result = type_text(&mut input, "é\t");
        assert!(matches!(result, Err(InputError::InvalidParams(m)) if m.contains("together")));
        assert!(log.borrow().is_empty());
    }

    #[test]
    fn finishes_the_keysyms_when_the_preparation_fails() {
        let (mut input, log, _) = input_with(Behaviour {
            fail_prepare: true,
            ..any_unicode()
        });
        assert!(type_text(&mut input, "é").is_err());
        assert_eq!(*log.borrow(), ["finish"]);
    }

    #[test]
    fn counts_only_the_characters_that_need_a_key_against_the_batch() {
        let (mut input, log, _) = input_with(Behaviour {
            batch: 1,
            needs_key_chars: "日".into(),
            ..any_unicode()
        });
        assert!(type_text(&mut input, "aé日b").is_ok());
        assert_eq!(log.borrow().iter().filter(|l| *l == "finish").count(), 1);
    }

    #[test]
    fn keeps_a_held_key_for_a_character_of_the_layout() {
        let (mut input, log, _) = input_with(Behaviour {
            layout: Some("fr".into()),
            layout_chars: "a".into(),
            ..any_unicode()
        });
        for params in [
            json!({"code": 29, "down": true}),
            json!({"char": "a", "down": true}),
            json!({"char": "a", "down": false}),
        ] {
            assert!(input.call("input.key", &params).is_ok());
        }
        assert_eq!(
            *log.borrow(),
            ["key 29 true", "prepare a", "sym a", "finish"]
        );
    }

    #[test]
    fn presses_a_keysym_character_once_and_remembers_it_until_the_release() {
        let (mut input, log, _) = input_with(any_unicode());
        let key = |input: &mut Input, down: bool| {
            input
                .call("input.key", &json!({"char": "é", "down": down}))
                .ok()
                .unwrap()["changed"]
                .as_bool()
                .unwrap()
        };
        assert!(key(&mut input, true));
        assert!(!key(&mut input, true));
        assert!(key(&mut input, false));
        assert!(!key(&mut input, false));
        assert_eq!(*log.borrow(), ["prepare é", "sym é", "finish"]);
    }

    #[test]
    fn reports_how_the_backend_types_unicode() {
        for (unicode, name) in [
            (Unicode::None, "none"),
            (Unicode::Layout, "layout"),
            (Unicode::Any, "any"),
        ] {
            let (mut input, _, _) = input_with(Behaviour {
                unicode,
                ..Behaviour::default()
            });
            let info = input.call("input.info", &Value::Null).ok().unwrap();
            assert_eq!(info["unicode"], name);
        }
    }
}
