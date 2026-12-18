//! Mutter: GNOME Shell refuses its own screenshot service to every client but a few of its own, so the extension of
//! the driver takes the picture inside the shell and hands it over on the session bus.

use zbus::blocking::{Connection, Proxy as BusProxy};

use super::{Backend, CaptureError, Target};
use crate::window::mutter::{connect_to_extension, INTERFACE, OBJECT_PATH};
use crate::window::Rect;

const ERROR_NO_SUCH_WINDOW: &str = "io.appium.LinuxDriver.Error.NoSuchWindow";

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

    fn screenshot(&mut self, target: &Target) -> Result<Vec<u8>, CaptureError> {
        let proxy = BusProxy::new(&self.bus, self.owner.as_str(), OBJECT_PATH, INTERFACE)
            .map_err(|e| CaptureError::Failed(format!("the GNOME Shell extension failed: {e}")))?;
        let called = match target {
            // A width of 0 means the whole screen
            Target::Screen => proxy.call("Screenshot", &(0, 0, 0, 0)),
            Target::Area(Rect {
                x,
                y,
                width,
                height,
            }) => proxy.call("Screenshot", &(*x, *y, *width, *height)),
            Target::Window(id) => proxy.call("ScreenshotWindow", &(id.as_str(),)),
        };
        called.map_err(|e| match e {
            zbus::Error::MethodError(name, ..) if name.as_str().ends_with("UnknownMethod") => {
                CaptureError::Unavailable(
                    "the GNOME Shell extension of the driver is too old for screenshots; install it again and restart the shell"
                        .into(),
                )
            }
            zbus::Error::MethodError(name, message, _) if name.as_str() == ERROR_NO_SUCH_WINDOW => {
                CaptureError::NotFound(message.unwrap_or_else(|| "the window is gone".into()))
            }
            e => CaptureError::Failed(format!("the GNOME Shell extension failed: {e}")),
        })
    }
}
