//! Screen capture: takes a screenshot of the screen, of an area of it or of a window, through the compositor. Wayland gives
//! clients no way to read the screen, so each compositor has its own channel: the ScreenShot2 service of KWin, and for
//! Mutter the extension of the driver (Shell's own screenshot service refuses every client but a few of its own).

mod jpeg;
#[cfg(target_os = "linux")]
mod kwin;
#[cfg(target_os = "linux")]
mod mutter;

use std::time::{Duration, Instant};

use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::compositor::{Lazy, Rect, RETRY_AFTER};

/// Why a `capture.*` call failed
#[derive(Debug)]
pub enum CaptureError {
    /// The session has no capture channel
    Unavailable(String),
    MethodNotFound(String),
    InvalidParams(String),
    /// The window does not exist (anymore)
    NotFound(String),
    /// The compositor refused or failed the request, which says nothing about the next one
    Failed(String),
    /// The connection to the compositor is gone or broken: the backend is dropped and connected again after a pause
    Disconnected(String),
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

/// Owns the backend, which is connected on first use and again after the connection was lost
pub struct Capture {
    backend: Lazy<dyn Backend>,
}

impl Capture {
    pub fn new() -> Self {
        Self::with_connector(Box::new(connect_to_compositor), RETRY_AFTER)
    }

    /// Runs a `capture.*` method
    pub fn call(&mut self, method: &str, params: &Value) -> Result<Value, CaptureError> {
        // The compositor, with its connection, has this long from here
        let deadline = Instant::now() + BUDGET;
        match method {
            "capture.screenshot" => {
                let p: ScreenshotParams = parse(params)?;
                let encoding = p.encoding()?;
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
                    let base64 = base64::engine::general_purpose::STANDARD;
                    Ok(match encoding {
                        Encoding::Png => json!({
                            "backend": backend.name(),
                            "png": base64.encode(backend.screenshot(&target, deadline)?),
                        }),
                        Encoding::Jpeg { quality, scale } => {
                            let raster = backend.screenshot_raster(&target, deadline)?;
                            json!({
                                "backend": backend.name(),
                                "jpeg": base64.encode(jpeg::encode_jpeg(raster, quality, scale)?),
                            })
                        }
                    })
                })
            }
            other => Err(CaptureError::MethodNotFound(format!(
                "method '{other}' is not implemented"
            ))),
        }
    }

    fn with_connector(connect: Connector, retry_after: Duration) -> Self {
        Self {
            backend: Lazy::new(connect, retry_after),
        }
    }

    /// Runs an operation on the backend. Only a lost connection drops it: what the compositor reports for a request, such
    /// as an area outside the screen, says nothing about the next screenshot.
    fn run<T>(
        &mut self,
        op: impl FnOnce(&mut dyn Backend) -> Result<T, CaptureError>,
    ) -> Result<T, CaptureError> {
        let backend = self.backend.get().map_err(CaptureError::Unavailable)?;
        let result = op(backend);
        if let Err(CaptureError::Disconnected(message)) = &result {
            self.backend.lose(message.clone());
        }
        result
    }
}

/// Method names that `Capture::call` handles
pub fn handles(method: &str) -> bool {
    method.starts_with("capture.")
}

/// The time that the compositor has to answer a request. The encoding of the picture comes after it, and the driver
/// gives up at 30 s, so this is well below that.
const BUDGET: Duration = Duration::from_secs(20);
/// How long one call to the compositor may take, and so the probes of a connection that does not answer. A call and
/// the wait for the image after it share the `BUDGET`.
#[cfg(target_os = "linux")]
const BUS_TIMEOUT: Duration = Duration::from_secs(10);
/// The largest side of an area; no screen is larger, and it keeps the arithmetic of a backend safe
const MAX_SIDE: i32 = 100_000;
/// The largest picture, as raw bytes: 8K by 8K, or four 4K screens side by side. A compositor allocates it before
/// it renders, so it is limited before the request is sent.
const MAX_IMAGE_BYTES: u64 = 256 << 20;
/// The quality of a JPEG picture that a request gives none for
const DEFAULT_JPEG_QUALITY: u8 = 80;

/// A compositor-specific capture channel
trait Backend {
    fn name(&self) -> &'static str;
    /// @param deadline - When the request has to be answered
    /// @returns The target as a PNG image
    fn screenshot(&mut self, target: &Target, deadline: Instant) -> Result<Vec<u8>, CaptureError>;
    /// @returns The target as pixels, for an encoder that is not PNG. A backend that has the raw image gives it as it
    /// is; the default decodes the PNG that the backend gives, which is a deflate and an inflate that the pixels need
    /// not go through.
    fn screenshot_raster(
        &mut self,
        target: &Target,
        deadline: Instant,
    ) -> Result<jpeg::Raster, CaptureError> {
        jpeg::decode_png(&self.screenshot(target, deadline)?)
    }
}

type Connector = Box<dyn Fn() -> Result<Box<dyn Backend>, String>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScreenshotParams {
    area: Option<Rect>,
    window: Option<String>,
    format: Option<Format>,
    quality: Option<u8>,
    scale: Option<u8>,
}

/// The format of the picture that a request asks for
#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Format {
    Png,
    Jpeg,
}

/// How the picture goes out
#[derive(Clone, Copy)]
enum Encoding {
    Png,
    Jpeg { quality: u8, scale: u8 },
}

impl ScreenshotParams {
    /// @returns How to encode the picture. The quality and the scale are the options of JPEG, so PNG refuses them.
    fn encoding(&self) -> Result<Encoding, CaptureError> {
        let percent = |name: &str, value: Option<u8>, default: u8| match value {
            None => Ok(default),
            Some(v @ 1..=100) => Ok(v),
            Some(v) => Err(CaptureError::InvalidParams(format!(
                "the {name} must be between 1 and 100, got {v}"
            ))),
        };
        if self.format.unwrap_or(Format::Png) == Format::Png {
            if self.quality.is_some() || self.scale.is_some() {
                return Err(CaptureError::InvalidParams(
                    "the quality and the scale need the format 'jpeg'".into(),
                ));
            }
            return Ok(Encoding::Png);
        }
        Ok(Encoding::Jpeg {
            quality: percent("quality", self.quality, DEFAULT_JPEG_QUALITY)?,
            scale: percent("scale", self.scale, 100)?,
        })
    }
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
        start.unsigned_abs() <= MAX_SIDE as u32
            && size <= MAX_SIDE
            && start.checked_add(size).is_some()
    };
    if !fits(area.x, area.width) || !fits(area.y, area.height) {
        return Err(CaptureError::InvalidParams(format!(
            "the area is larger than {MAX_SIDE} pixels"
        )));
    }
    if i64::from(area.width) * i64::from(area.height) * 4 > MAX_IMAGE_BYTES as i64 {
        return Err(CaptureError::InvalidParams(format!(
            "the area has more than {} million pixels",
            MAX_IMAGE_BYTES / 4 / 1_000_000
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
        fn screenshot(
            &mut self,
            target: &Target,
            _deadline: Instant,
        ) -> Result<Vec<u8>, CaptureError> {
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
            Err(CaptureError::Disconnected(_)) => "disconnected",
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

    /// A backend whose screenshot is a real PNG of 2 by 2 pixels
    struct Pixels;

    impl Backend for Pixels {
        fn name(&self) -> &'static str {
            "pixels"
        }
        fn screenshot(
            &mut self,
            _target: &Target,
            _deadline: Instant,
        ) -> Result<Vec<u8>, CaptureError> {
            let mut out = Vec::new();
            let mut encoder = png::Encoder::new(&mut out, 2, 2);
            encoder.set_color(png::ColorType::Rgb);
            encoder.set_depth(png::BitDepth::Eight);
            encoder
                .write_header()
                .unwrap()
                .write_image_data(&[90; 12])
                .unwrap();
            Ok(out)
        }
    }

    fn capture_pixels() -> Capture {
        Capture::with_connector(
            Box::new(|| Ok(Box::new(Pixels) as Box<dyn Backend>)),
            Duration::ZERO,
        )
    }

    #[test]
    fn takes_a_screenshot_as_jpeg_with_a_default_quality() {
        let result = capture_pixels()
            .call("capture.screenshot", &json!({"format": "jpeg"}))
            .ok()
            .unwrap();
        assert!(result.get("png").is_none());
        let jpeg = base64::engine::general_purpose::STANDARD
            .decode(result["jpeg"].as_str().unwrap())
            .unwrap();
        assert_eq!(jpeg[..2], [0xff, 0xd8]);
    }

    /// A backend that has the raw image: asked for a JPEG, it is not asked for a PNG
    struct Raw;

    impl Backend for Raw {
        fn name(&self) -> &'static str {
            "raw"
        }
        fn screenshot(
            &mut self,
            _target: &Target,
            _deadline: Instant,
        ) -> Result<Vec<u8>, CaptureError> {
            Ok(vec![0x89, b'P', b'N', b'G'])
        }
        fn screenshot_raster(
            &mut self,
            _target: &Target,
            _deadline: Instant,
        ) -> Result<jpeg::Raster, CaptureError> {
            Ok(jpeg::Raster {
                width: 2,
                height: 2,
                rgb: vec![90; 12],
            })
        }
    }

    #[test]
    fn takes_a_jpeg_from_the_raw_image_of_a_backend_that_has_it_and_a_png_from_its_png() {
        let mut capture = Capture::with_connector(
            Box::new(|| Ok(Box::new(Raw) as Box<dyn Backend>)),
            Duration::ZERO,
        );
        let jpeg = capture
            .call("capture.screenshot", &json!({"format": "jpeg"}))
            .ok()
            .unwrap();
        assert_eq!(jpeg["backend"], "raw");
        assert!(jpeg["jpeg"].is_string());
        let png = capture
            .call("capture.screenshot", &Value::Null)
            .ok()
            .unwrap();
        assert_eq!(png["png"], "iVBORw==");
    }

    #[test]
    fn takes_a_screenshot_as_jpeg_with_a_quality_and_a_scale() {
        let params = json!({"format": "jpeg", "quality": 30, "scale": 50});
        assert_eq!(
            code(capture_pixels().call("capture.screenshot", &params)),
            "ok"
        );
    }

    #[test]
    fn refuses_a_format_that_is_unknown_or_options_that_do_not_fit_it() {
        let log = Log::default();
        let mut capture = capture(&log);
        for params in [
            json!({"format": "gif"}),
            json!({"quality": 50}),
            json!({"format": "png", "scale": 50}),
            json!({"format": "jpeg", "quality": 0}),
            json!({"format": "jpeg", "quality": 101}),
            json!({"format": "jpeg", "scale": 0}),
            json!({"format": "jpeg", "scale": 300}),
            json!({"format": "jpeg", "quality": -1}),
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
    fn reports_a_picture_that_cannot_be_converted_as_failed() {
        let log = Log::default();
        let params = json!({"format": "jpeg"});
        assert_eq!(
            code(capture(&log).call("capture.screenshot", &params)),
            "failed"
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

    type Results = Rc<RefCell<Vec<Result<Vec<u8>, CaptureError>>>>;

    /// Answers the requests with the results in turn
    struct Scripted {
        results: Results,
    }

    impl Backend for Scripted {
        fn name(&self) -> &'static str {
            "scripted"
        }
        fn screenshot(
            &mut self,
            _target: &Target,
            _deadline: Instant,
        ) -> Result<Vec<u8>, CaptureError> {
            self.results.borrow_mut().remove(0)
        }
    }

    fn scripted(results: Vec<Result<Vec<u8>, CaptureError>>) -> (Capture, Rc<RefCell<u32>>) {
        let results = Rc::new(RefCell::new(results));
        let connects = Rc::new(RefCell::new(0));
        let counted = connects.clone();
        let capture = Capture::with_connector(
            Box::new(move || {
                *counted.borrow_mut() += 1;
                Ok(Box::new(Scripted {
                    results: results.clone(),
                }) as Box<dyn Backend>)
            }),
            Duration::from_secs(60),
        );
        (capture, connects)
    }

    #[test]
    fn keeps_the_connection_when_the_compositor_refuses_a_request() {
        let (mut capture, connects) = scripted(vec![
            Err(CaptureError::Failed(
                "the area is not inside the screen".into(),
            )),
            Err(CaptureError::Unavailable("cancelled".into())),
            Ok(vec![1]),
        ]);
        assert_eq!(
            code(capture.call("capture.screenshot", &Value::Null)),
            "failed"
        );
        assert_eq!(
            code(capture.call("capture.screenshot", &Value::Null)),
            "unavailable"
        );
        assert_eq!(code(capture.call("capture.screenshot", &Value::Null)), "ok");
        assert_eq!(*connects.borrow(), 1);
    }

    #[test]
    fn drops_the_connection_when_it_is_lost_and_answers_unavailable_during_the_pause() {
        let (mut capture, connects) = scripted(vec![Err(CaptureError::Disconnected(
            "the bus is gone".into(),
        ))]);
        assert_eq!(
            code(capture.call("capture.screenshot", &Value::Null)),
            "disconnected"
        );
        let again = capture.call("capture.screenshot", &Value::Null);
        assert!(matches!(&again, Err(CaptureError::Unavailable(m)) if m == "the bus is gone"));
        assert_eq!(*connects.borrow(), 1);
    }

    #[test]
    fn refuses_an_area_with_more_pixels_than_a_picture_may_have() {
        let log = Log::default();
        let mut capture = capture(&log);
        let too_many = json!({"area": {"x": 0, "y": 0, "width": 8000, "height": 8400}});
        assert_eq!(
            code(capture.call("capture.screenshot", &too_many)),
            "invalid"
        );
        let tall = json!({"area": {"x": 0, "y": 0, "width": 800, "height": 20000}});
        assert_eq!(code(capture.call("capture.screenshot", &tall)), "ok");
    }

    #[test]
    fn takes_an_area_at_the_smallest_integer_as_invalid() {
        let log = Log::default();
        let params = json!({"area": {"x": i32::MIN, "y": 0, "width": 5, "height": 5}});
        assert_eq!(
            code(capture(&log).call("capture.screenshot", &params)),
            "invalid"
        );
    }
}
