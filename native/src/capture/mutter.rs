//! Mutter: GNOME Shell refuses its own screenshot service to every client but a few of its own, so the extension of
//! the driver takes the picture inside the shell and hands it over on the session bus.

use zbus::blocking::{Connection, Proxy as BusProxy};

use super::{Backend, CaptureError};
use crate::window::mutter::{connect_to_extension, INTERFACE, OBJECT_PATH};
use crate::window::Rect;

struct Mutter {
    bus: Connection,
    /// The unique name of the shell that serves the extension; see `connect_to_extension`
    owner: String,
}

/// Connects to the extension of a running gnome-shell
pub fn connect() -> Result<Box<dyn Backend>, String> {
    let (bus, owner) = connect_to_extension()?;
    Ok(Box::new(Mutter { bus, owner }))
}

impl Backend for Mutter {
    fn name(&self) -> &'static str {
        "mutter"
    }

    fn screenshot(&mut self, area: Option<Rect>) -> Result<Vec<u8>, CaptureError> {
        // No width means the whole screen
        let Rect {
            x,
            y,
            width,
            height,
        } = area.unwrap_or(Rect {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
        });
        BusProxy::new(&self.bus, self.owner.as_str(), OBJECT_PATH, INTERFACE)
            .and_then(|extension| extension.call("Screenshot", &(x, y, width, height)))
            .map_err(|e| match e {
                zbus::Error::MethodError(name, ..) if name.as_str().ends_with("UnknownMethod") => {
                    CaptureError::Unavailable(
                        "the GNOME Shell extension of the driver is too old for screenshots; install it again and restart the shell"
                            .into(),
                    )
                }
                e => CaptureError::Failed(format!("the GNOME Shell extension failed: {e}")),
            })
    }
}
