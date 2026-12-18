//! Wayland data-control (`ext-data-control-v1`, KWin 6.4 and later, or `wlr-data-control-v1`, KWin 6.0 to 6.3 and
//! wlroots): a client that has no window reads and sets the selection. The compositor does not ask for a focus, but the
//! program that owns the clipboard has to answer, and it can be slow or stuck, so the reading has a deadline.

use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use wl_clipboard_rs::copy::{self, MimeType as CopyMime, Options, Source};
use wl_clipboard_rs::paste::{self, ClipboardType, MimeType, Seat};

use super::{Backend, ClipboardError, MAX_TEXT_BYTES};

/// The text types that count as text, as on GNOME, in the order that they are tried
const TEXT_TYPES: [&str; 4] = [
    "text/plain;charset=utf-8",
    "UTF8_STRING",
    "text/plain",
    "STRING",
];
/// How long a new connection may take to show the clipboard that was just set
const SET_VISIBLE_WITHIN: Duration = Duration::from_secs(3);
/// Whether a read waits for its owner; a stuck owner holds a thread and its descriptors, so there is one at a time
static READING: AtomicBool = AtomicBool::new(false);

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
        within(&READING, deadline, read_text)?
    }

    fn set_text(&mut self, text: &str, deadline: Instant) -> Result<(), ClipboardError> {
        let bytes: Box<[u8]> = text.as_bytes().into();
        let (prepared, answer) = mpsc::channel();
        let (served, ended) = mpsc::channel();
        // Nobody joins the thread: it serves the text to the programs that paste, until another program takes over the
        // clipboard or the helper ends
        thread::spawn(move || {
            let mut options = Options::new();
            options.foreground(true);
            match options.prepare_copy(Source::Bytes(bytes), CopyMime::Text) {
                Ok(copy) => {
                    let _ = prepared.send(Ok(()));
                    let _ = served.send(copy.serve().map_err(|e| explain_copy(&e)));
                }
                Err(e) => {
                    let _ = prepared.send(Err(explain_copy(&e)));
                }
            }
        });
        match answer.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(result) => result?,
            Err(_) => {
                return Err(ClipboardError::Failed(
                    "the compositor did not take the clipboard in time".into(),
                ))
            }
        }
        // Preparing only queues the request; the serving thread sends it, so ask the compositor what it shows now
        wait_until_visible(&ended, deadline.min(Instant::now() + SET_VISIBLE_WITHIN))
    }
}

/// Waits until a new connection sees text on the clipboard, or the serving of it failed
fn wait_until_visible(
    ended: &mpsc::Receiver<Result<(), ClipboardError>>,
    until: Instant,
) -> Result<(), ClipboardError> {
    loop {
        if let Ok(result) = ended.try_recv() {
            // Serving that ended without a fault means that another program took the clipboard over at once
            return result;
        }
        let shown = paste::get_mime_types(ClipboardType::Regular, Seat::Unspecified)
            .is_ok_and(|types| TEXT_TYPES.iter().any(|t| types.contains(*t)));
        if shown {
            return Ok(());
        }
        if Instant::now() >= until {
            return Err(ClipboardError::Failed(
                "the compositor did not show the new clipboard in time".into(),
            ));
        }
        thread::sleep(Duration::from_millis(20));
    }
}

/// Runs the job on a thread and waits for it until the deadline. A job that does not end keeps the gate closed, so the
/// next call fails at once instead of starting another thread that is stuck as well.
fn within<T: Send + 'static>(
    gate: &'static AtomicBool,
    deadline: Instant,
    job: impl FnOnce() -> T + Send + 'static,
) -> Result<T, ClipboardError> {
    if gate.swap(true, Ordering::SeqCst) {
        return Err(ClipboardError::Failed(
            "an earlier read of the clipboard is still waiting for the program that owns it".into(),
        ));
    }
    let (done, answer) = mpsc::channel();
    thread::spawn(move || {
        let result = job();
        gate.store(false, Ordering::SeqCst);
        let _ = done.send(result);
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
    let offered = match paste::get_mime_types(ClipboardType::Regular, Seat::Unspecified) {
        Ok(types) => types,
        Err(paste::Error::ClipboardEmpty | paste::Error::NoMimeType) => return Ok(String::new()),
        Err(e) => {
            return Err(ClipboardError::Failed(format!(
                "cannot read the clipboard: {e}"
            )))
        }
    };
    let Some(kind) = TEXT_TYPES.iter().find(|t| offered.contains(**t)) else {
        return Ok(String::new());
    };
    match paste::get_contents(
        ClipboardType::Regular,
        Seat::Unspecified,
        MimeType::Specific(kind),
    ) {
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
    fn gives_up_on_a_job_that_does_not_end_and_refuses_another_meanwhile() {
        static GATE: AtomicBool = AtomicBool::new(false);
        let deadline = Instant::now() + Duration::from_millis(50);
        let result = within(&GATE, deadline, || {
            thread::sleep(Duration::from_millis(400))
        });
        assert!(matches!(result, Err(ClipboardError::Failed(_))));
        let again = within(&GATE, Instant::now() + Duration::from_secs(5), || 1);
        assert!(matches!(again, Err(ClipboardError::Failed(m)) if m.contains("earlier read")));
        thread::sleep(Duration::from_millis(600));
        assert_eq!(
            within(&GATE, Instant::now() + Duration::from_secs(5), || 2).unwrap(),
            2
        );
    }

    #[test]
    fn returns_what_a_job_ends_with() {
        static GATE: AtomicBool = AtomicBool::new(false);
        let deadline = Instant::now() + Duration::from_secs(5);
        assert_eq!(within(&GATE, deadline, || 7).unwrap(), 7);
    }

    #[test]
    fn reports_a_serving_that_failed_before_the_clipboard_showed() {
        let (served, ended) = mpsc::channel();
        served
            .send(Err(ClipboardError::Failed("socket closed".into())))
            .unwrap();
        let result = wait_until_visible(&ended, Instant::now() + Duration::from_secs(5));
        assert!(matches!(result, Err(ClipboardError::Failed(m)) if m == "socket closed"));
    }
}
