//! Mutter: GNOME Shell has no data-control protocol for other clients, so the extension of the driver reads and sets
//! the clipboard inside the shell and answers on the session bus.

use std::time::Instant;

use zbus::blocking::{Connection, Proxy as BusProxy};

use super::{Backend, ClipboardError, BUS_TIMEOUT, MAX_TEXT_BYTES};
use crate::compositor::{
    classify, connect_to_extension, Fault, EXTENSION_INTERFACE, EXTENSION_PATH,
};

struct Mutter {
    bus: Connection,
    /// The unique name of the shell that serves the extension; see `connect_to_extension`
    owner: String,
}

/// Connects to the extension of a running gnome-shell
pub fn connect() -> Result<Box<dyn Backend>, String> {
    let (bus, owner) = connect_to_extension(BUS_TIMEOUT)?;
    Ok(Box::new(Mutter { bus, owner }))
}

impl Mutter {
    fn proxy(&self) -> Result<BusProxy<'_>, ClipboardError> {
        BusProxy::new(
            &self.bus,
            self.owner.as_str(),
            EXTENSION_PATH,
            EXTENSION_INTERFACE,
        )
        .map_err(|e| {
            ClipboardError::Disconnected(format!("cannot reach the GNOME Shell extension: {e}"))
        })
    }
}

impl Backend for Mutter {
    fn name(&self) -> &'static str {
        "mutter"
    }

    fn get_text(&mut self, _deadline: Instant) -> Result<String, ClipboardError> {
        let text: String = self
            .proxy()?
            .call("GetClipboardText", &())
            .map_err(explain)?;
        if text.len() > MAX_TEXT_BYTES {
            return Err(ClipboardError::Failed(format!(
                "the clipboard holds more than {MAX_TEXT_BYTES} bytes of text"
            )));
        }
        Ok(text)
    }

    fn set_text(&mut self, text: &str, _deadline: Instant) -> Result<(), ClipboardError> {
        self.proxy()?
            .call::<_, _, ()>("SetClipboardText", &(text,))
            .map_err(explain)
    }
}

fn explain(e: zbus::Error) -> ClipboardError {
    match (classify(&e), &e) {
        (Fault::Lost, _) => {
            ClipboardError::Disconnected(format!("lost the GNOME Shell extension: {e}"))
        }
        (Fault::TimedOut, _) => ClipboardError::Failed(
            "the GNOME Shell extension did not answer in time; the program that owns the clipboard may be stuck".into(),
        ),
        (Fault::Refused, zbus::Error::MethodError(name, ..)) if name.ends_with("UnknownMethod") => {
            ClipboardError::Unavailable(
                "the GNOME Shell extension of the driver is too old for the clipboard; run \
                 `appium driver run linux configure-gnome-session -- --keep-settings` again and log in again"
                    .into(),
            )
        }
        (Fault::Refused, _) => ClipboardError::Failed(format!("the GNOME Shell extension failed: {e}")),
    }
}
