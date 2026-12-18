//! Wayland data-control (`ext-data-control-v1`, KWin 6.4 and later, or `wlr-data-control-v1`, KWin 6.0 to 6.3 and
//! wlroots): a client that has no window reads and sets the selection. The compositor does not ask for a focus, but the
//! program that owns the clipboard has to answer, and it can be slow or stuck, so the reading has a deadline.

use std::io::{ErrorKind, Read};
use std::os::fd::AsFd;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use rustix::event::{poll, PollFd, PollFlags};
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
/// How long a new connection may take to show the text that was just set
const CONFIRM_WITHIN: Duration = Duration::from_secs(3);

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
        read_text(deadline)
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
        // Preparing only queues the request; the serving thread sends it. So read the clipboard back, which also shows
        // that a program that pastes gets the text.
        confirm(text, &ended, deadline.min(Instant::now() + CONFIRM_WITHIN))
    }
}

/// Waits until the clipboard reads as the text that was set, or the serving of it failed
fn confirm(
    text: &str,
    ended: &mpsc::Receiver<Result<(), ClipboardError>>,
    until: Instant,
) -> Result<(), ClipboardError> {
    loop {
        if let Ok(result) = ended.try_recv() {
            // Serving that ended without a fault means that another program took the clipboard over at once
            return result;
        }
        if read_text(until).is_ok_and(|read| read == text) {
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

fn read_text(deadline: Instant) -> Result<String, ClipboardError> {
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
        Ok((reader, _mime)) => read_limited(reader, deadline),
        // The owner dropped the type meanwhile
        Err(paste::Error::ClipboardEmpty | paste::Error::NoMimeType) => Ok(String::new()),
        Err(e) => Err(ClipboardError::Failed(format!(
            "cannot read the clipboard: {e}"
        ))),
    }
}

/// Reads the text until the owner closes its end. A reader that is dropped at the deadline closes the pipe, which ends
/// the transfer on the side of the owner too. A text over `MAX_TEXT_BYTES` is an error rather than a cut.
fn read_limited(mut reader: impl Read + AsFd, deadline: Instant) -> Result<String, ClipboardError> {
    let failed = |e: &dyn std::fmt::Display| {
        ClipboardError::Failed(format!("cannot read the clipboard: {e}"))
    };
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let wait = deadline.saturating_duration_since(Instant::now());
        if wait.is_zero() {
            return Err(ClipboardError::Failed(
                "the program that owns the clipboard did not hand it over in time".into(),
            ));
        }
        let timeout = rustix::time::Timespec::try_from(wait).unwrap_or_default();
        let mut fds = [PollFd::new(&reader, PollFlags::IN)];
        match poll(&mut fds, Some(&timeout)) {
            Ok(0) | Err(rustix::io::Errno::INTR) => continue,
            Err(e) => return Err(failed(&e)),
            Ok(_) => {}
        }
        // The pipe is readable, or closed by the owner, so this does not wait
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => bytes.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(failed(&e)),
        }
        if bytes.len() > MAX_TEXT_BYTES {
            return Err(ClipboardError::Failed(format!(
                "the clipboard holds more than {MAX_TEXT_BYTES} bytes of text"
            )));
        }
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
    use std::io::{pipe, Write};

    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(5)
    }

    fn read(content: &[u8]) -> Result<String, ClipboardError> {
        let (reader, mut writer) = pipe().unwrap();
        let content = content.to_vec();
        let feeder = thread::spawn(move || {
            let _ = writer.write_all(&content);
        });
        let result = read_limited(reader, soon());
        let _ = feeder.join();
        result
    }

    #[test]
    fn reads_the_text_of_a_clipboard() {
        assert_eq!(read("héllo".as_bytes()).unwrap(), "héllo");
        assert_eq!(read(b"").unwrap(), "");
    }

    #[test]
    fn refuses_a_text_over_the_limit_but_not_one_at_it() {
        assert!(read(&vec![b'a'; MAX_TEXT_BYTES]).is_ok());
        let result = read(&vec![b'a'; MAX_TEXT_BYTES + 1]);
        assert!(matches!(result, Err(ClipboardError::Failed(_))));
    }

    #[test]
    fn replaces_what_is_no_utf8() {
        assert_eq!(read(&[b'a', 0xe9]).unwrap(), "a\u{fffd}");
    }

    #[test]
    fn gives_up_on_an_owner_that_keeps_the_pipe_open_without_writing() {
        let (reader, writer) = pipe().unwrap();
        let started = Instant::now();
        let result = read_limited(reader, started + Duration::from_millis(100));
        assert!(matches!(result, Err(ClipboardError::Failed(m)) if m.contains("in time")));
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(writer);
    }

    #[test]
    fn gives_up_on_an_owner_that_writes_a_little_and_stalls() {
        let (reader, mut writer) = pipe().unwrap();
        writer.write_all(b"abc").unwrap();
        let result = read_limited(reader, Instant::now() + Duration::from_millis(100));
        assert!(matches!(result, Err(ClipboardError::Failed(_))));
        drop(writer);
    }

    #[test]
    fn reports_a_serving_that_failed_before_the_clipboard_showed() {
        let (served, ended) = mpsc::channel();
        served
            .send(Err(ClipboardError::Failed("socket closed".into())))
            .unwrap();
        let result = confirm("x", &ended, soon());
        assert!(matches!(result, Err(ClipboardError::Failed(m)) if m == "socket closed"));
    }
}
