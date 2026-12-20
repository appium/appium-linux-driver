//! Displays: lists the monitors of the session with their logical position and size, and their scale. Both KWin and
//! Mutter describe them to every Wayland client (`wl_output` and `xdg_output`), so no compositor needs its own channel.

#[cfg(target_os = "linux")]
mod mutter;
#[cfg(target_os = "linux")]
mod wayland;

use serde::Serialize;
use serde_json::{json, Value};

use crate::compositor::Rect;

/// Why a `display.*` call failed
#[derive(Debug)]
pub enum DisplayError {
    /// The session has no Wayland display to ask
    Unavailable(String),
    MethodNotFound(String),
    /// The compositor failed or described no monitor
    Failed(String),
}

/// A monitor, in the coordinate space of the compositor
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Display {
    /// The name of the connector, such as `DP-1`; `output-<n>` if the compositor gives none
    pub id: String,
    /// What the compositor says about the monitor, such as its make and model; the id if it says nothing
    pub name: String,
    /// The position and size in logical pixels, which is what pointer, window and area coordinates use
    pub rect: Rect,
    /// The size of the current mode in pixels, turned like the monitor
    pub pixel_width: i32,
    pub pixel_height: i32,
    /// Pixels per logical pixel, e.g. 1.25
    pub scale: f64,
    /// Whether this is the main monitor; exactly one is. If the compositor does not say, the first by position is.
    pub primary: bool,
}

/// Method names that `Displays::call` handles
pub fn handles(method: &str) -> bool {
    method.starts_with("display.")
}

/// Answers `display.*` calls; each one reads the monitors afresh, since they come and go
pub struct Displays;

impl Displays {
    pub fn new() -> Self {
        Self
    }

    /// Runs a `display.*` method
    pub fn call(&mut self, method: &str, _params: &Value) -> Result<Value, DisplayError> {
        match method {
            "display.list" => Ok(json!({ "displays": list()? })),
            other => Err(DisplayError::MethodNotFound(format!(
                "method '{other}' is not implemented"
            ))),
        }
    }
}

/// What the compositor says about one monitor; every part is optional, since it arrives in separate events
#[derive(Default, Debug, Clone)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub struct Raw {
    pub global: u32,
    pub name: Option<String>,
    pub description: Option<String>,
    pub position: Option<(i32, i32)>,
    pub logical_size: Option<(i32, i32)>,
    /// The size of the current mode, before the monitor is turned
    pub mode: Option<(i32, i32)>,
    /// Whether the monitor is turned by a quarter or three
    pub turned: bool,
    /// The whole-number scale of `wl_output`, 1 if the compositor says nothing
    pub integer_scale: i32,
    /// The position from `wl_output.geometry`, which is the logical one in the compositors that matter
    pub geometry_position: Option<(i32, i32)>,
}

/// Builds the list from what the compositor said, and the connector that it names as the primary one if it does; the
/// monitors without a size are left out, and the rest is ordered by position
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn describe(raws: &[Raw], primary: Option<&str>) -> Vec<Display> {
    let mut displays: Vec<Display> = raws.iter().filter_map(describe_one).collect();
    displays.sort_by(|a, b| (a.rect.x, a.rect.y, &a.id).cmp(&(b.rect.x, b.rect.y, &b.id)));
    // A name that no monitor has is as good as none
    let index = primary
        .and_then(|name| displays.iter().position(|d| d.id == name))
        .unwrap_or(0);
    if let Some(display) = displays.get_mut(index) {
        display.primary = true;
    }
    displays
}

#[cfg(target_os = "linux")]
fn list() -> Result<Vec<Display>, DisplayError> {
    wayland::list()
}

#[cfg(not(target_os = "linux"))]
fn list() -> Result<Vec<Display>, DisplayError> {
    Err(DisplayError::Unavailable(
        "displays need a Linux desktop session".into(),
    ))
}

fn describe_one(raw: &Raw) -> Option<Display> {
    let scale_hint = f64::from(raw.integer_scale.max(1));
    let mode = raw
        .mode
        .map(|(w, h)| if raw.turned { (h, w) } else { (w, h) });
    // Without a logical size the mode and the whole-number scale give one
    let (width, height) = raw.logical_size.or_else(|| {
        mode.map(|(w, h)| {
            (
                (f64::from(w) / scale_hint).round() as i32,
                (f64::from(h) / scale_hint).round() as i32,
            )
        })
    })?;
    if width <= 0 || height <= 0 {
        return None;
    }
    let (pixel_width, pixel_height) = mode.unwrap_or((
        (f64::from(width) * scale_hint).round() as i32,
        (f64::from(height) * scale_hint).round() as i32,
    ));
    let (x, y) = raw.position.or(raw.geometry_position).unwrap_or((0, 0));
    let id = raw
        .name
        .clone()
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| format!("output-{}", raw.global));
    Some(Display {
        name: raw
            .description
            .as_deref()
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .map_or_else(|| id.clone(), str::to_string),
        id,
        rect: Rect {
            x,
            y,
            width,
            height,
        },
        pixel_width,
        pixel_height,
        scale: scale_of(pixel_width, width),
        primary: false,
    })
}

/// The scale as the compositor sets it: a multiple of 1/120, which a logical size rounded to whole pixels does not
/// give back exactly
fn scale_of(pixels: i32, logical: i32) -> f64 {
    ((f64::from(pixels) / f64::from(logical)) * 120.0).round() / 120.0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(
        global: u32,
        name: &str,
        position: (i32, i32),
        logical: (i32, i32),
        mode: (i32, i32),
    ) -> Raw {
        Raw {
            global,
            name: Some(name.into()),
            position: Some(position),
            logical_size: Some(logical),
            mode: Some(mode),
            integer_scale: 1,
            ..Raw::default()
        }
    }

    #[test]
    fn describes_a_monitor_with_a_fractional_scale() {
        let displays = describe(
            &[raw(1, "Virtual-2", (2048, 0), (1280, 720), (1600, 900))],
            None,
        );
        assert_eq!(displays.len(), 1);
        let d = &displays[0];
        assert_eq!((d.id.as_str(), d.name.as_str()), ("Virtual-2", "Virtual-2"));
        assert_eq!(
            d.rect,
            Rect {
                x: 2048,
                y: 0,
                width: 1280,
                height: 720
            }
        );
        assert_eq!((d.pixel_width, d.pixel_height), (1600, 900));
        assert_eq!(d.scale, 1.25);
        // The rect is nested like the rect of a window, and the other fields are in camel case
        let json = serde_json::to_value(d).unwrap();
        assert_eq!(
            json["rect"],
            json!({"x": 2048, "y": 0, "width": 1280, "height": 720})
        );
        assert_eq!(json["pixelWidth"], 1600);
        assert_eq!(json["primary"], true);
    }

    #[test]
    fn rounds_the_scale_to_a_multiple_of_one_over_120() {
        // 2560 pixels at 175% are 1462.857 logical pixels, which the compositor rounds to 1463
        let displays = describe(&[raw(1, "DP-1", (0, 0), (1463, 823), (2560, 1440))], None);
        assert_eq!(displays[0].scale, 1.75);
        assert_eq!(scale_of(3840, 2560), 1.5);
        assert_eq!(scale_of(1920, 1920), 1.0);
    }

    #[test]
    fn turns_the_mode_of_a_monitor_that_is_turned() {
        let mut portrait = raw(1, "DP-2", (0, 0), (1080, 1920), (1920, 1080));
        portrait.turned = true;
        let d = &describe(&[portrait], None)[0];
        assert_eq!((d.pixel_width, d.pixel_height), (1080, 1920));
        assert_eq!(d.scale, 1.0);
    }

    #[test]
    fn orders_by_position_and_names_a_monitor_without_a_name() {
        let mut unnamed = raw(7, "", (1920, 0), (1280, 720), (1280, 720));
        unnamed.name = None;
        unnamed.description = Some(" Dell U2720Q ".into());
        let displays = describe(
            &[unnamed, raw(3, "DP-1", (0, 0), (1920, 1080), (1920, 1080))],
            None,
        );
        let ids: Vec<_> = displays.iter().map(|d| d.id.as_str()).collect();
        assert_eq!(ids, ["DP-1", "output-7"]);
        assert_eq!(displays[1].name, "Dell U2720Q");
    }

    #[test]
    fn falls_back_to_the_mode_and_the_whole_number_scale_without_a_logical_size() {
        let mut old = raw(1, "HDMI-1", (0, 0), (0, 0), (2560, 1600));
        old.logical_size = None;
        old.position = None;
        old.geometry_position = Some((10, 20));
        old.integer_scale = 2;
        let d = &describe(&[old], None)[0];
        assert_eq!(
            d.rect,
            Rect {
                x: 10,
                y: 20,
                width: 1280,
                height: 800
            }
        );
        assert_eq!(d.scale, 2.0);
    }

    #[test]
    fn leaves_out_a_monitor_without_a_size() {
        let mut empty = raw(1, "X", (0, 0), (0, 0), (0, 0));
        empty.logical_size = None;
        empty.mode = None;
        assert!(describe(&[empty], None).is_empty());
        assert!(describe(&[raw(2, "Y", (0, 0), (0, 600), (800, 600))], None).is_empty());
    }

    #[test]
    fn marks_the_monitor_that_the_compositor_names_as_primary() {
        let raws = [
            raw(1, "DP-1", (0, 0), (1920, 1080), (1920, 1080)),
            raw(2, "DP-2", (1920, 0), (1280, 720), (1280, 720)),
        ];
        let primaries = |name: Option<&str>| -> Vec<bool> {
            describe(&raws, name).iter().map(|d| d.primary).collect()
        };
        assert_eq!(primaries(Some("DP-2")), [false, true]);
        // Exactly one is primary: the first by position if the compositor says nothing or names none that exists
        assert_eq!(primaries(None), [true, false]);
        assert_eq!(primaries(Some("HDMI-9")), [true, false]);
    }

    #[test]
    fn reports_an_unknown_method_as_not_found() {
        assert!(matches!(
            Displays::new().call("display.nope", &Value::Null),
            Err(DisplayError::MethodNotFound(_))
        ));
        assert!(handles("display.list") && !handles("input.info"));
    }
}
