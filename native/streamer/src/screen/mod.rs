//! How a compositor gives out a PipeWire node for the screen. KWin does it through its `zkde_screencast_unstable_v1`
//! Wayland protocol, which it offers to a program only if its desktop file lists the interface (or the session sets
//! `KWIN_WAYLAND_NO_PERMISSION_CHECKS`); Mutter through `org.gnome.Mutter.ScreenCast` on the session bus, which any
//! program may use. Either way the node stays as long as the session object does, so a `ScreenStream` holds it.

mod gnome;
mod kde;

use std::time::Duration;

use zbus::blocking::{fdo::DBusProxy, Connection};
use zbus::names::BusName;

use crate::params::Area;

const KWIN_NAME: &str = "org.kde.KWin";
const MUTTER_SCREENCAST_NAME: &str = "org.gnome.Mutter.ScreenCast";
/// How long a compositor may take to answer; it answers at once when it can
pub const ANSWER_TIMEOUT: Duration = Duration::from_secs(8);

/// The PipeWire node of a screen, as long as this lives
pub struct ScreenStream {
    pub node: u32,
    /// The compositor that made it, `kwin` or `mutter`
    pub source: &'static str,
    _session: Box<dyn Send>,
}

/// The compositor of the session that has a way to stream
enum Compositor {
    Kwin,
    Mutter,
}

fn detect() -> Result<Compositor, String> {
    let bus =
        Connection::session().map_err(|e| format!("cannot connect to the session bus: {e}"))?;
    let dbus = DBusProxy::new(&bus).map_err(|e| format!("cannot ask the session bus: {e}"))?;
    let has_owner = |name: &'static str| {
        BusName::try_from(name)
            .ok()
            .and_then(|name| dbus.name_has_owner(name).ok())
            .unwrap_or(false)
    };
    if has_owner(MUTTER_SCREENCAST_NAME) {
        Ok(Compositor::Mutter)
    } else if has_owner(KWIN_NAME) {
        Ok(Compositor::Kwin)
    } else {
        Err("the session has no KWin and no Mutter that can stream the screen".into())
    }
}

/// @returns The compositor that this session can stream from; the reason if there is none
pub fn probe() -> Result<&'static str, String> {
    match detect()? {
        Compositor::Mutter => Ok("mutter"),
        Compositor::Kwin => kde::probe().map(|()| "kwin"),
    }
}

/// Asks the compositor to stream an area of the screen to a PipeWire node
///
/// @param area - What to stream, in logical pixels
/// @returns The node, and what keeps it alive
pub fn open(area: Area) -> Result<ScreenStream, String> {
    match detect()? {
        Compositor::Mutter => gnome::open(area),
        Compositor::Kwin => kde::open(area),
    }
}
