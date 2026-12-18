//! Wayland data-control (`ext-data-control-v1`, KWin 6.4 and later, or `wlr-data-control-v1`, KWin 6.0 to 6.3 and
//! wlroots): a client that has no window reads and sets the selection. The compositor does not ask for a focus, but the
//! program that owns the clipboard has to answer, and it can be slow or stuck, so the reading has a deadline.

use std::io::Read;
use std::sync::mpsc;
use std::thread;
use std::time::Instant;

use wl_clipboard_rs::copy::{self, MimeType as CopyMime, Options, Source};
use wl_clipboard_rs::paste::{self, ClipboardType, MimeType, Seat};

use super::{Backend, ClipboardError, MAX_TEXT_BYTES};

/// Every call opens its own connection, so there is nothing to keep but the proof that the compositor has the protocol
struct Wayland;

/// Checks that the compositor of `WAYLAND_DISPLAY` offers a data-control protocol
pub fn connect() -> Result<Box<dyn Backend>, String> {
    match paste::get_mime_types(ClipboardType::Regular, Seat::Unspecified) {
        Ok(_) | Err(paste::Error::ClipboardEmpty | paste::Error::NoMimeType) => {
            Ok(Box::new(Wayland))
        }
        Err(paste::Error::MissingProtocol { .. }) => {
            Err("the compositor offers neither ext-data-control nor wlr-data-control".into())
        }
        Err(e) => Err(e.to_string()),
    }
}

impl Backend for Wayland {
    fn name(&self) -> &'static str {
        "data-control"
    }

    fn get_text(&mut self, deadline: Instant) -> Result<String, ClipboardError> {
        // A program that owns the clipboard and does not answer blocks the read without end, so it runs aside
        within(deadline, read_text)?
    }

    fn set_text(&mut self, text: &str, deadline: Instant) -> Result<(), ClipboardError> {
        let bytes: Box<[u8]> = text.as_bytes().into();
        let (prepared, answer) = mpsc::channel();
        // Nobody joins the thread: it serves the text to the programs that paste, until another program takes over the
        // clipboard or the helper ends
        thread::spawn(move || {
            let mut options = Options::new();
            options.foreground(true);
            match options.prepare_copy(Source::Bytes(bytes), CopyMime::Text) {
                Ok(copy) => {
                    let _ = prepared.send(Ok(()));
                    let _ = copy.serve();
                }
                Err(e) => {
                    let _ = prepared.send(Err(explain_copy(&e)));
                }
            }
        });
        match answer.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(result) => result,
            Err(_) => Err(ClipboardError::Failed(
                "the compositor did not take the clipboard in time".into(),
            )),
        }
    }
}

/// Runs the job on a thread and waits for it until the deadline
fn within<T: Send + 'static>(
    deadline: Instant,
    job: impl FnOnce() -> T + Send + 'static,
) -> Result<T, ClipboardError> {
    let (done, answer) = mpsc::channel();
    thread::spawn(move || {
        let _ = done.send(job());
    });
    answer
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| {
            ClipboardError::Failed(
                "the program that owns the clipboard did not hand it over in time".into(),
            )
        })
}

fn read_text() -> Result<String, ClipboardError> {
    match paste::get_contents(ClipboardType::Regular, Seat::Unspecified, MimeType::Text) {
        Ok((reader, _mime)) => read_limited(reader),
        // Nothing, or something that is no text (an image)
        Err(paste::Error::ClipboardEmpty | paste::Error::NoMimeType) => Ok(String::new()),
        Err(e) => Err(ClipboardError::Failed(format!(
            "cannot read the clipboard: {e}"
        ))),
    }
}

/// Reads at most `MAX_TEXT_BYTES` of text; a longer one is an error rather than a cut
fn read_limited(reader: impl Read) -> Result<String, ClipboardError> {
    let mut bytes = Vec::new();
    reader
        .take(MAX_TEXT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| ClipboardError::Failed(format!("cannot read the clipboard: {e}")))?;
    if bytes.len() > MAX_TEXT_BYTES {
        return Err(ClipboardError::Failed(format!(
            "the clipboard holds more than {MAX_TEXT_BYTES} bytes of text"
        )));
    }
    // The programs offer UTF-8 under the first of the text types; a program that does not gets replacement characters
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn explain_copy(e: &copy::Error) -> ClipboardError {
    ClipboardError::Failed(format!("cannot set the clipboard: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::time::Duration;

    #[test]
    fn reads_the_text_of_a_clipboard() {
        assert_eq!(
            read_limited(Cursor::new("héllo".as_bytes())).unwrap(),
            "héllo"
        );
        assert_eq!(read_limited(Cursor::new(Vec::new())).unwrap(), "");
    }

    #[test]
    fn refuses_a_text_over_the_limit_but_not_one_at_it() {
        assert!(read_limited(Cursor::new(vec![b'a'; MAX_TEXT_BYTES])).is_ok());
        let result = read_limited(Cursor::new(vec![b'a'; MAX_TEXT_BYTES + 1]));
        assert!(matches!(result, Err(ClipboardError::Failed(_))));
    }

    #[test]
    fn replaces_what_is_no_utf8() {
        assert_eq!(
            read_limited(Cursor::new(vec![b'a', 0xe9])).unwrap(),
            "a\u{fffd}"
        );
    }

    #[test]
    fn gives_up_on_a_job_that_does_not_end() {
        let deadline = Instant::now() + Duration::from_millis(50);
        let result = within(deadline, || thread::sleep(Duration::from_secs(5)));
        assert!(matches!(result, Err(ClipboardError::Failed(_))));
    }

    #[test]
    fn returns_what_a_job_ends_with() {
        let deadline = Instant::now() + Duration::from_secs(5);
        assert_eq!(within(deadline, || 7).unwrap(), 7);
    }
}
