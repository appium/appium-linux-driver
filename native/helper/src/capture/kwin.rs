//! KWin: its screenshot service writes the raw image, and the helper encodes it as PNG, or turns it into pixels for a
//! JPEG without the PNG that would be decoded at once. KWin that has
//! `org.kde.KWin.ScreenShot3` (unreleased: the development line after 6.8) hands the image over in a memfd; every
//! released KWin has `ScreenShot2`, which writes it into a pipe that the caller gives. KWin 6.7 and older let a client
//! use ScreenShot2 only through a desktop file that lists `org.kde.KWin.ScreenShot2` in
//! `X-KDE-DBUS-Restricted-Interfaces`. Both need a compositor that renders to an image: through an OpenGL context in
//! every release up to 6.8.4, and on the development line also through a render device without one.

use std::collections::HashMap;
use std::fs::File;
use std::io::ErrorKind;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::os::unix::fs::FileExt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::channel;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use rustix::event::{poll, PollFd, PollFlags};
use rustix::fs::{fcntl_getfl, fcntl_setfl, OFlags};
use zbus::blocking::{Connection, Proxy as BusProxy};
use zbus::zvariant::{Dict, Fd, OwnedValue, Structure, StructureBuilder, Value};

use super::jpeg::Raster;
use super::{Backend, CaptureError, Target, BUS_TIMEOUT, MAX_IMAGE_BYTES};
use crate::compositor::{classify, connect_to_kwin, Fault, Rect};

const PATH: &str = "/org/kde/KWin/ScreenShot2";
const INTERFACE: &str = "org.kde.KWin.ScreenShot2";
const PATH_3: &str = "/org/kde/KWin/ScreenShot3";
const INTERFACE_3: &str = "org.kde.KWin.ScreenShot3";
/// The version of ScreenShot3 that the memfd path was written for
const VERSION_3: u32 = 1;
/// The size that the pipe for ScreenShot2 is asked to have: the most that an unprivileged process may usually ask for
const PIPE_SIZE: usize = 1 << 20;
/// How often the reading of a pipe looks at the deadline and at a cancelled request
const PIPE_POLL: Duration = Duration::from_millis(100);

struct Kwin {
    bus: Connection,
    /// The unique name of the KWin that was found, so that a program that takes the name later is not asked
    owner: String,
    /// Whether KWin has the ScreenShot3 that this was written for, which is then used
    memfd: bool,
}

/// Connects to a running KWin
pub fn connect() -> Result<Box<dyn Backend>, String> {
    let (bus, owner) = connect_to_kwin(BUS_TIMEOUT)?;
    let memfd = BusProxy::new(&bus, owner.as_str(), PATH_3, INTERFACE_3)
        .and_then(|proxy| proxy.get_property::<u32>("Version"))
        .is_ok_and(|version| version == VERSION_3);
    Ok(Box::new(Kwin { bus, owner, memfd }))
}

impl Backend for Kwin {
    fn name(&self) -> &'static str {
        "kwin"
    }

    fn screenshot(&mut self, target: &Target, deadline: Instant) -> Result<Vec<u8>, CaptureError> {
        let (image, data) = self.take(target, deadline)?;
        encode(&image, &data)
    }

    fn screenshot_raster(
        &mut self,
        target: &Target,
        deadline: Instant,
    ) -> Result<Raster, CaptureError> {
        let (image, data) = self.take(target, deadline)?;
        rasterize(&image, &data)
    }
}

type Reply = (HashMap<String, OwnedValue>, Vec<u8>);

impl Kwin {
    /// @returns The raw image of the target, and what KWin says of it
    fn take(&self, target: &Target, deadline: Instant) -> Result<(Image, Vec<u8>), CaptureError> {
        let (meta, data) = if self.memfd {
            self.capture_to_memfd(target)?
        } else {
            self.capture_to_pipe(target, deadline)?
        };
        Ok((Image::from_reply(&meta)?, data))
    }

    /// ScreenShot3: the answer carries the memfd that holds the image
    fn capture_to_memfd(&self, target: &Target) -> Result<Reply, CaptureError> {
        let proxy = self.proxy(PATH_3, INTERFACE_3)?;
        let (method, body) = build_request(target, None);
        let (fd, meta): (zbus::zvariant::OwnedFd, HashMap<String, OwnedValue>) =
            proxy.call(method, &body).map_err(|e| explain(&e, target))?;
        let data = read_memfd(OwnedFd::from(fd))
            .map_err(|e| CaptureError::Failed(format!("cannot read the image: {e}")))?;
        Ok((meta, data))
    }

    /// ScreenShot2: the caller gives a pipe, and KWin writes the image into it, on a thread of its own that goes on
    /// after the answer
    fn capture_to_pipe(&self, target: &Target, deadline: Instant) -> Result<Reply, CaptureError> {
        let (reader, writer) = rustix::pipe::pipe_with(rustix::pipe::PipeFlags::CLOEXEC)
            .map_err(|e| CaptureError::Failed(format!("cannot open a pipe: {e}")))?;
        // KWin writes the image in pieces that fit the pipe, and each is a wake-up of both sides: a larger pipe is a few
        // pieces instead of hundreds. The limit of an unprivileged process may be lower, and the default size works too.
        let _ = rustix::pipe::fcntl_setpipe_size(&reader, PIPE_SIZE);
        // Only the reading end is made non-blocking: the writing end is shared with KWin, which sets its own flags on it
        fcntl_setfl(
            &reader,
            fcntl_getfl(&reader).unwrap_or(OFlags::empty()) | OFlags::NONBLOCK,
        )
        .map_err(|e| CaptureError::Failed(format!("cannot open a pipe: {e}")))?;
        // The reading goes on beside the call, since a pipe holds little and KWin may write before it answers
        let cancelled = Arc::new(AtomicBool::new(false));
        let (sender, received) = channel();
        let reading = cancelled.clone();
        thread::spawn(move || {
            let _ = sender.send(read_pipe(reader, deadline, &reading));
        });
        let proxy = self.proxy(PATH, INTERFACE)?;
        let (method, body) = build_request(target, Some(writer.as_fd()));
        let called: Result<HashMap<String, OwnedValue>, zbus::Error> = proxy.call(method, &body);
        // Our end of the pipe closes with the message, so that the end of the image is the end of the data
        drop(body);
        drop(writer);
        let meta = match called {
            Ok(meta) => meta,
            Err(e) => {
                cancelled.store(true, Ordering::Relaxed);
                return Err(explain(&e, target));
            }
        };
        // The reading ends at the deadline whatever KWin does with its end of the pipe
        let data = received
            .recv()
            .map_err(|_| CaptureError::Failed("reading the image failed".into()))?
            .map_err(|e| match e.kind() {
                ErrorKind::TimedOut => {
                    CaptureError::Failed("KWin did not finish the image in time".into())
                }
                _ => CaptureError::Failed(format!("cannot read the image: {e}")),
            })?;
        Ok((meta, data))
    }

    fn proxy(
        &self,
        path: &'static str,
        interface: &'static str,
    ) -> Result<BusProxy<'_>, CaptureError> {
        BusProxy::new(&self.bus, self.owner.as_str(), path, interface)
            .map_err(|e| CaptureError::Disconnected(format!("cannot reach KWin: {e}")))
    }
}

/// The method that takes the target, and its arguments: the target, the options, and for ScreenShot2 the pipe
fn build_request<'a>(
    target: &Target,
    pipe: Option<BorrowedFd<'a>>,
) -> (&'static str, Structure<'a>) {
    let mut options: HashMap<&str, Value> = HashMap::new();
    let mut body = StructureBuilder::new();
    let method = match target {
        Target::Screen => "CaptureWorkspace",
        Target::Area(Rect {
            x,
            y,
            width,
            height,
        }) => {
            body = body
                .append_field(Value::from(*x))
                .append_field(Value::from(*y))
                .append_field(Value::from(*width as u32))
                .append_field(Value::from(*height as u32));
            "CaptureArea"
        }
        Target::Window(id) => {
            // The window as the frame rect has it: with the decorations, and without the shadow
            options.insert("include-decoration", Value::from(true));
            options.insert("include-shadow", Value::from(false));
            body = body.append_field(Value::from(id.clone()));
            "CaptureWindow"
        }
    };
    body = body.append_field(Value::from(Dict::from(options)));
    if let Some(pipe) = pipe {
        body = body.append_field(Value::from(Fd::from(pipe)));
    }
    (method, body.build().expect("a body has fields"))
}

/// Reads the pipe until the writers close it, within the deadline and until the request is cancelled. The reading end
/// is non-blocking, so that a peer that keeps the other end open ends this at the deadline and not never.
fn read_pipe(
    reader: OwnedFd,
    deadline: Instant,
    cancelled: &AtomicBool,
) -> std::io::Result<Vec<u8>> {
    let mut data = Vec::new();
    let mut chunk = vec![0u8; 1 << 16];
    loop {
        if cancelled.load(Ordering::Relaxed) || Instant::now() >= deadline {
            return Err(ErrorKind::TimedOut.into());
        }
        let mut fds = [PollFd::new(&reader, PollFlags::IN)];
        let wait = PIPE_POLL.min(deadline.saturating_duration_since(Instant::now()));
        let timeout = rustix::time::Timespec::try_from(wait).unwrap_or_default();
        match poll(&mut fds, Some(&timeout)) {
            Err(rustix::io::Errno::INTR) => continue,
            other => other?,
        };
        match rustix::io::read(&reader, &mut chunk) {
            Ok(0) => return Ok(data),
            Ok(read) => {
                data.extend_from_slice(&chunk[..read]);
                if data.len() as u64 > MAX_IMAGE_BYTES {
                    return Err(std::io::Error::other("the image is too large"));
                }
            }
            Err(e) if e == rustix::io::Errno::AGAIN || e == rustix::io::Errno::INTR => {}
            Err(e) => return Err(e.into()),
        }
    }
}

/// Reads the memfd from its start; KWin sized it to the image, and a position that it left in the shared file is not ours
fn read_memfd(fd: OwnedFd) -> std::io::Result<Vec<u8>> {
    let file = File::from(fd);
    let size = file.metadata()?.len();
    if size > MAX_IMAGE_BYTES {
        return Err(std::io::Error::other(format!("the image has {size} bytes")));
    }
    let mut data = vec![0; size as usize];
    file.read_exact_at(&mut data, 0)?;
    Ok(data)
}

fn explain(e: &zbus::Error, target: &Target) -> CaptureError {
    match classify(e) {
        Fault::Lost => return CaptureError::Disconnected(format!("lost KWin: {e}")),
        Fault::TimedOut => return CaptureError::Failed("KWin did not answer in time".into()),
        Fault::Refused => {}
    }
    let name = match e {
        zbus::Error::MethodError(name, ..) => name.as_str(),
        _ => "",
    };
    if name.ends_with(".Error.NoAuthorized") {
        CaptureError::Unavailable(
            "KWin does not let the helper take screenshots: up to KWin 6.7 a desktop file has to list \
             org.kde.KWin.ScreenShot2 in X-KDE-DBUS-Restricted-Interfaces, or KWIN_SCREENSHOT_NO_PERMISSION_CHECKS=1 \
             has to be set in the environment of KWin (`appium driver run linux configure-kde-session` writes the \
             desktop file)"
                .into(),
        )
    } else if name.ends_with(".Error.Cancelled") {
        CaptureError::Unavailable(
            "KWin cancelled the screenshot: it cannot render to an image (it needs an OpenGL context, and an area \
             beyond the texture size of the GPU fails the same way), or the window is excluded from screenshots"
                .into(),
        )
    } else if let (true, Target::Window(id)) = (name.ends_with(".Error.InvalidWindow"), target) {
        CaptureError::NotFound(format!("window {id} no longer exists"))
    } else {
        CaptureError::Failed(format!("KWin failed to take the screenshot: {e}"))
    }
}

/// What KWin tells about the raw image that it wrote
#[derive(Debug, PartialEq)]
struct Image {
    width: u32,
    height: u32,
    stride: u32,
    /// A `QImage::Format`
    format: u32,
}

impl Image {
    fn from_reply(meta: &HashMap<String, OwnedValue>) -> Result<Self, CaptureError> {
        let number = |key: &str| -> Result<u32, CaptureError> {
            meta.get(key)
                .and_then(|value| u32::try_from(value.clone()).ok())
                .ok_or_else(|| {
                    CaptureError::Failed(format!("KWin did not tell the {key} of the image"))
                })
        };
        let kind: Option<String> = meta
            .get("type")
            .and_then(|v| String::try_from(v.clone()).ok());
        if kind.as_deref().is_some_and(|kind| kind != "raw") {
            return Err(CaptureError::Failed(format!(
                "KWin sent an image of type '{}', not raw",
                kind.unwrap_or_default()
            )));
        }
        Ok(Self {
            width: number("width")?,
            height: number("height")?,
            stride: number("stride")?,
            format: number("format")?,
        })
    }
}

/// The `QImage::Format` values that KWin renders to, as the bytes of a pixel in memory order on a little-endian host
const FORMAT_RGB32: u32 = 4;
const FORMAT_ARGB32: u32 = 5;
const FORMAT_ARGB32_PREMULTIPLIED: u32 = 6;
const FORMAT_RGBX8888: u32 = 16;
const FORMAT_RGBA8888: u32 = 17;
const FORMAT_RGBA8888_PREMULTIPLIED: u32 = 18;

/// Turns the bytes of a pixel in memory order into straight RGBA
type Convert = fn([u8; 4]) -> [u8; 4];

/// Where the pixels are in the data of an image
struct Layout {
    /// The bytes of a row without the padding
    row: usize,
    /// The bytes of all rows, with the padding
    size: usize,
}

/// Encodes the raw image as PNG. An image without transparency goes out as RGB, a quarter smaller, and with the fast
/// compression: the helper answers nothing else while it encodes.
fn encode(image: &Image, data: &[u8]) -> Result<Vec<u8>, CaptureError> {
    let layout = check_layout(image, data)?;
    let (convert, opaque) = pick_converter(image.format)?;
    write_png(image, data, &layout, convert, opaque)
}

/// Turns the raw image into RGB pixels without padding; the transparency is dropped, as a screen has none
fn rasterize(image: &Image, data: &[u8]) -> Result<Raster, CaptureError> {
    let layout = check_layout(image, data)?;
    let (convert, _) = pick_converter(image.format)?;
    let (width, height) = (image.width as usize, image.height as usize);
    let mut rgb = Vec::with_capacity(width * height * 3);
    for line in data[..layout.size].chunks_exact(image.stride as usize) {
        for pixel in line[..layout.row].as_chunks::<4>().0 {
            let [r, g, b, _] = convert(*pixel);
            rgb.extend_from_slice(&[r, g, b]);
        }
    }
    Ok(Raster { width, height, rgb })
}

/// @returns Where the rows are, if the data holds an image of the size that KWin said
fn check_layout(image: &Image, data: &[u8]) -> Result<Layout, CaptureError> {
    let (width, height, stride) = (
        image.width as usize,
        image.height as usize,
        image.stride as usize,
    );
    let row = width.checked_mul(4).filter(|row| *row <= stride);
    let size = row.and_then(|_| stride.checked_mul(height));
    let (Some(row), Some(size)) = (row, size) else {
        return Err(CaptureError::Failed(
            "KWin sent an image with a wrong size".into(),
        ));
    };
    if width == 0 || height == 0 || data.len() < size {
        return Err(CaptureError::Failed(format!(
            "KWin sent {} bytes for an image of {size}",
            data.len()
        )));
    }
    Ok(Layout { row, size })
}

/// @returns How to read the pixels of a `QImage::Format`, and whether it has no transparency
fn pick_converter(format: u32) -> Result<(Convert, bool), CaptureError> {
    Ok(match format {
        FORMAT_RGB32 => (|[b, g, r, _]| [r, g, b, 255], true),
        FORMAT_ARGB32 => (|[b, g, r, a]| [r, g, b, a], false),
        FORMAT_ARGB32_PREMULTIPLIED => (|[b, g, r, a]| straighten(r, g, b, a), false),
        FORMAT_RGBX8888 => (|[r, g, b, _]| [r, g, b, 255], true),
        FORMAT_RGBA8888 => (|pixel| pixel, false),
        FORMAT_RGBA8888_PREMULTIPLIED => (|[r, g, b, a]| straighten(r, g, b, a), false),
        other => {
            return Err(CaptureError::Failed(format!(
                "KWin sent an image in the format {other}, which the helper cannot read"
            )))
        }
    })
}

fn write_png(
    image: &Image,
    data: &[u8],
    layout: &Layout,
    convert: Convert,
    opaque: bool,
) -> Result<Vec<u8>, CaptureError> {
    let Layout { row, size } = *layout;
    let failed =
        |e: &dyn std::fmt::Display| CaptureError::Failed(format!("cannot encode the image: {e}"));
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, image.width, image.height);
    encoder.set_color(if opaque {
        png::ColorType::Rgb
    } else {
        png::ColorType::Rgba
    });
    encoder.set_depth(png::BitDepth::Eight);
    // The fast compression is only used when the image is given in one piece, not through a stream writer
    encoder.set_compression(png::Compression::Fast);
    // Its default filter, `Adaptive`, tries several for each row
    encoder.set_filter(png::Filter::Sub);
    let mut header = encoder.write_header().map_err(|e| failed(&e))?;
    if image.format == FORMAT_RGBA8888 && image.stride as usize == row {
        header
            .write_image_data(&data[..size])
            .map_err(|e| failed(&e))?;
    } else {
        let channels = if opaque { 3 } else { 4 };
        let mut pixels =
            Vec::with_capacity(image.width as usize * image.height as usize * channels);
        for line in data[..size].chunks_exact(image.stride as usize) {
            for pixel in line[..row].as_chunks::<4>().0 {
                let [r, g, b, a] = convert(*pixel);
                pixels.extend_from_slice(&[r, g, b]);
                if !opaque {
                    pixels.push(a);
                }
            }
        }
        header.write_image_data(&pixels).map_err(|e| failed(&e))?;
    }
    header.finish().map_err(|e| failed(&e))?;
    Ok(png)
}

/// @returns The pixel with the color channels divided by the alpha
fn straighten(r: u8, g: u8, b: u8, a: u8) -> [u8; 4] {
    [
        unpremultiply(r, a),
        unpremultiply(g, a),
        unpremultiply(b, a),
        a,
    ]
}

fn unpremultiply(channel: u8, alpha: u8) -> u8 {
    match alpha {
        0 => 0,
        255 => channel,
        alpha => {
            ((u32::from(channel) * 255 + u32::from(alpha) / 2) / u32::from(alpha)).min(255) as u8
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image(width: u32, height: u32, stride: u32, format: u32) -> Image {
        Image {
            width,
            height,
            stride,
            format,
        }
    }

    /// Encodes the image and reads the PNG back
    fn round_trip(image: &Image, data: &[u8]) -> (png::ColorType, Vec<u8>) {
        let png = encode(image, data).unwrap();
        let mut reader = png::Decoder::new(std::io::Cursor::new(png))
            .read_info()
            .unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut pixels).unwrap();
        assert_eq!((info.width, info.height), (image.width, image.height));
        pixels.truncate(info.buffer_size());
        (info.color_type, pixels)
    }

    #[test]
    fn reads_bgrx_as_rgb_and_drops_the_padding_of_a_row() {
        // Two pixels per row, a stride of 12 bytes: 4 bytes of padding
        let data = [
            1, 2, 3, 255, 4, 5, 6, 255, 0, 0, 0, 0, //
            7, 8, 9, 255, 10, 11, 12, 255, 0, 0, 0, 0,
        ];
        let (color, pixels) = round_trip(&image(2, 2, 12, FORMAT_RGB32), &data);
        assert_eq!(color, png::ColorType::Rgb);
        assert_eq!(pixels, [3, 2, 1, 6, 5, 4, 9, 8, 7, 12, 11, 10]);
    }

    #[test]
    fn undoes_the_premultiplied_alpha() {
        let data = [64, 32, 16, 128, 9, 9, 9, 0];
        let (color, pixels) = round_trip(&image(2, 1, 8, FORMAT_ARGB32_PREMULTIPLIED), &data);
        assert_eq!(color, png::ColorType::Rgba);
        assert_eq!(pixels, [32, 64, 128, 128, 0, 0, 0, 0]);
    }

    #[test]
    fn keeps_straight_formats_and_makes_opaque_ones_rgb() {
        let (color, pixels) = round_trip(&image(1, 1, 4, FORMAT_RGBA8888), &[1, 2, 3, 4]);
        assert_eq!((color, pixels), (png::ColorType::Rgba, vec![1, 2, 3, 4]));
        let (color, pixels) = round_trip(&image(1, 1, 4, FORMAT_RGBX8888), &[1, 2, 3, 0]);
        assert_eq!((color, pixels), (png::ColorType::Rgb, vec![1, 2, 3]));
        let (color, pixels) = round_trip(&image(1, 1, 4, FORMAT_ARGB32), &[3, 2, 1, 9]);
        assert_eq!((color, pixels), (png::ColorType::Rgba, vec![1, 2, 3, 9]));
    }

    #[test]
    fn writes_straight_pixels_without_padding_as_they_are_and_with_padding_row_by_row() {
        let (_, plain) = round_trip(&image(2, 1, 8, FORMAT_RGBA8888), &[1, 2, 3, 4, 5, 6, 7, 8]);
        assert_eq!(plain, [1, 2, 3, 4, 5, 6, 7, 8]);
        let padded = [1, 2, 3, 4, 0, 0, 0, 0, 5, 6, 7, 8, 0, 0, 0, 0];
        let (_, rows) = round_trip(&image(1, 2, 8, FORMAT_RGBA8888), &padded);
        assert_eq!(rows, [1, 2, 3, 4, 5, 6, 7, 8]);
    }

    #[test]
    fn refuses_what_does_not_fit_the_description() {
        assert!(
            encode(&image(2, 2, 8, FORMAT_RGB32), &[0; 15]).is_err(),
            "too little data"
        );
        assert!(
            encode(&image(2, 1, 4, FORMAT_RGB32), &[0; 8]).is_err(),
            "stride below a row"
        );
        assert!(
            encode(&image(0, 1, 4, FORMAT_RGB32), &[0; 4]).is_err(),
            "no width"
        );
        assert!(
            encode(&image(1, 1, 4, 99), &[0; 4]).is_err(),
            "unknown format"
        );
        assert!(encode(&image(u32::MAX, u32::MAX, u32::MAX, FORMAT_RGB32), &[]).is_err());
    }

    #[test]
    fn reads_a_memfd_from_its_start_whatever_position_it_has() {
        use std::io::Write;
        let fd = rustix::fs::memfd_create("test", rustix::fs::MemfdFlags::CLOEXEC).unwrap();
        let mut file = File::from(fd);
        file.write_all(&[1, 2, 3, 4, 5, 6]).unwrap();
        // The position is at the end now, as it can be in a file that the writer shares
        assert_eq!(read_memfd(OwnedFd::from(file)).unwrap(), [1, 2, 3, 4, 5, 6]);
    }

    fn nonblocking_pipe() -> (OwnedFd, OwnedFd) {
        let (reader, writer) = rustix::pipe::pipe().unwrap();
        fcntl_setfl(&reader, OFlags::NONBLOCK).unwrap();
        (reader, writer)
    }

    #[test]
    fn reads_a_pipe_until_the_writer_closes_it() {
        let (reader, writer) = nonblocking_pipe();
        let writing = thread::spawn(move || {
            let mut file = File::from(writer);
            std::io::Write::write_all(&mut file, &[7; 200_000]).unwrap();
        });
        let deadline = Instant::now() + Duration::from_secs(10);
        let data = read_pipe(reader, deadline, &AtomicBool::new(false)).unwrap();
        writing.join().unwrap();
        assert_eq!(data.len(), 200_000);
    }

    #[test]
    fn stops_reading_at_the_deadline_when_the_writer_keeps_the_pipe_open() {
        let (reader, _writer) = nonblocking_pipe();
        let started = Instant::now();
        let deadline = started + Duration::from_millis(300);
        let error = read_pipe(reader, deadline, &AtomicBool::new(false)).unwrap_err();
        assert_eq!(error.kind(), ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn stops_reading_when_the_request_is_cancelled() {
        let (reader, _writer) = nonblocking_pipe();
        let deadline = Instant::now() + Duration::from_secs(60);
        let error = read_pipe(reader, deadline, &AtomicBool::new(true)).unwrap_err();
        assert_eq!(error.kind(), ErrorKind::TimedOut);
    }

    #[test]
    fn turns_the_raw_image_into_rgb_without_the_padding_and_the_transparency() {
        let data = [
            1, 2, 3, 255, 4, 5, 6, 255, 0, 0, 0, 0, //
            7, 8, 9, 255, 10, 11, 12, 255, 0, 0, 0, 0,
        ];
        let raster = rasterize(&image(2, 2, 12, FORMAT_RGB32), &data).unwrap();
        assert_eq!((raster.width, raster.height), (2, 2));
        assert_eq!(raster.rgb, [3, 2, 1, 6, 5, 4, 9, 8, 7, 12, 11, 10]);
    }

    #[test]
    fn reads_the_raw_image_of_each_format_as_the_png_does() {
        for (format, pixel) in [
            (FORMAT_ARGB32, [30, 20, 10, 128]),
            (FORMAT_ARGB32_PREMULTIPLIED, [15, 10, 5, 128]),
            (FORMAT_RGBX8888, [10, 20, 30, 0]),
            (FORMAT_RGBA8888, [10, 20, 30, 128]),
            (FORMAT_RGBA8888_PREMULTIPLIED, [5, 10, 15, 128]),
        ] {
            let (convert, _) = pick_converter(format).unwrap();
            let [r, g, b, _] = convert(pixel);
            let raster = rasterize(&image(1, 1, 4, format), &pixel).unwrap();
            assert_eq!(raster.rgb, [r, g, b], "format {format}");
        }
    }

    #[test]
    fn refuses_a_raw_image_that_is_too_short_or_in_a_format_that_it_cannot_read() {
        assert!(rasterize(&image(2, 2, 8, FORMAT_RGBA8888), &[0; 8]).is_err());
        assert!(rasterize(&image(1, 1, 4, 99), &[0; 4]).is_err());
    }

    #[test]
    fn reads_the_description_of_the_image() {
        let mut meta = HashMap::new();
        for (key, value) in [
            ("width", 3u32),
            ("height", 2),
            ("stride", 12),
            ("format", 6),
        ] {
            meta.insert(
                key.to_string(),
                OwnedValue::try_from(Value::from(value)).unwrap(),
            );
        }
        meta.insert(
            "type".into(),
            OwnedValue::try_from(Value::from("raw")).unwrap(),
        );
        assert_eq!(Image::from_reply(&meta).unwrap(), image(3, 2, 12, 6));
        meta.insert(
            "type".into(),
            OwnedValue::try_from(Value::from("png")).unwrap(),
        );
        assert!(Image::from_reply(&meta).is_err());
        meta.remove("width");
        meta.insert(
            "type".into(),
            OwnedValue::try_from(Value::from("raw")).unwrap(),
        );
        assert!(Image::from_reply(&meta).is_err());
    }
}
