//! KWin: its screenshot service writes the raw image, and the helper encodes it as PNG. KWin that has
//! `org.kde.KWin.ScreenShot3` (unreleased: the development line after 6.8) hands the image over in a memfd; every
//! released KWin has `ScreenShot2`, which writes it into a pipe that the caller gives. KWin 6.7 and older let a client
//! use ScreenShot2 only through a desktop file that lists `org.kde.KWin.ScreenShot2` in
//! `X-KDE-DBUS-Restricted-Interfaces`. Both need a compositor that renders to an image: through an OpenGL context in
//! every release up to 6.8.4, and on the development line also through a render device without one.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::fs::FileExt;
use std::sync::mpsc::channel;
use std::thread;

use zbus::blocking::{Connection, Proxy as BusProxy};
use zbus::zvariant::{OwnedValue, Value};

use super::{Backend, CaptureError, Target, BUS_TIMEOUT};
use crate::compositor::{connect_to_kwin, Rect};

const PATH: &str = "/org/kde/KWin/ScreenShot2";
const INTERFACE: &str = "org.kde.KWin.ScreenShot2";
const PATH_3: &str = "/org/kde/KWin/ScreenShot3";
const INTERFACE_3: &str = "org.kde.KWin.ScreenShot3";
/// The version of ScreenShot3 that the memfd path was written for
const VERSION_3: u32 = 1;
/// An image beyond this many bytes is not read: 256 MiB is 8K by 8K, or four 4K screens side by side with room to spare
const MAX_IMAGE_BYTES: u64 = 256 << 20;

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

    fn screenshot(&mut self, target: &Target) -> Result<Vec<u8>, CaptureError> {
        // The window of the compositor as the frame rect has it: with the decorations, and without the shadow
        let mut options: HashMap<&str, Value> = HashMap::new();
        if matches!(target, Target::Window(_)) {
            options.insert("include-decoration", Value::from(true));
            options.insert("include-shadow", Value::from(false));
        }
        let (meta, data) = if self.memfd {
            self.capture_to_memfd(target, options)?
        } else {
            self.capture_to_pipe(target, options)?
        };
        encode(&Image::from_reply(&meta)?, &data)
    }
}

type Reply = (HashMap<String, OwnedValue>, Vec<u8>);

impl Kwin {
    /// ScreenShot3: the answer carries the memfd that holds the image
    fn capture_to_memfd(
        &self,
        target: &Target,
        options: HashMap<&str, Value>,
    ) -> Result<Reply, CaptureError> {
        let proxy = self.proxy(PATH_3, INTERFACE_3)?;
        let called: Result<(zbus::zvariant::OwnedFd, HashMap<String, OwnedValue>), zbus::Error> =
            match target {
                Target::Screen => proxy.call("CaptureWorkspace", &(options,)),
                Target::Area(Rect {
                    x,
                    y,
                    width,
                    height,
                }) => proxy.call(
                    "CaptureArea",
                    &(*x, *y, *width as u32, *height as u32, options),
                ),
                Target::Window(id) => proxy.call("CaptureWindow", &(id.as_str(), options)),
            };
        let (fd, meta) = called.map_err(|e| explain(e, target))?;
        let data = read_memfd(OwnedFd::from(fd))
            .map_err(|e| CaptureError::Failed(format!("cannot read the image: {e}")))?;
        Ok((meta, data))
    }

    /// ScreenShot2: the caller gives a pipe, and KWin writes the image into it while it answers
    fn capture_to_pipe(
        &self,
        target: &Target,
        options: HashMap<&str, Value>,
    ) -> Result<Reply, CaptureError> {
        let (reader, writer) = rustix::pipe::pipe()
            .map_err(|e| CaptureError::Failed(format!("cannot open a pipe: {e}")))?;
        // KWin writes while it answers, and a pipe holds little, so the reading goes on beside the call
        let (sender, received) = channel();
        thread::spawn(move || {
            let _ = sender.send(read_all(reader));
        });
        let proxy = self.proxy(PATH, INTERFACE)?;
        let writer = zbus::zvariant::OwnedFd::from(writer);
        // The pipe goes with the message, so the end of the image is the end of the data
        let called: Result<HashMap<String, OwnedValue>, zbus::Error> = match target {
            Target::Screen => proxy.call("CaptureWorkspace", &(options, writer)),
            Target::Area(Rect {
                x,
                y,
                width,
                height,
            }) => proxy.call(
                "CaptureArea",
                &(*x, *y, *width as u32, *height as u32, options, writer),
            ),
            Target::Window(id) => proxy.call("CaptureWindow", &(id.as_str(), options, writer)),
        };
        let meta = called.map_err(|e| explain(e, target))?;
        // The bus timeout does not apply to the pipe: a peer that keeps it open must not hold the helper
        let data = received
            .recv_timeout(BUS_TIMEOUT)
            .map_err(|_| CaptureError::Failed("KWin did not finish the image".into()))?
            .map_err(|e| CaptureError::Failed(format!("cannot read the image: {e}")))?;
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

fn read_all(reader: OwnedFd) -> std::io::Result<Vec<u8>> {
    let mut data = Vec::new();
    File::from(reader)
        .take(MAX_IMAGE_BYTES)
        .read_to_end(&mut data)?;
    Ok(data)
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

fn explain(e: zbus::Error, target: &Target) -> CaptureError {
    let zbus::Error::MethodError(name, ..) = &e else {
        return CaptureError::Disconnected(format!("lost KWin: {e}"));
    };
    let name = name.as_str();
    if name.ends_with(".Error.NoAuthorized") {
        CaptureError::Unavailable(
            "KWin does not let the helper take screenshots: up to KWin 6.7 a desktop file has to list \
             org.kde.KWin.ScreenShot2 in X-KDE-DBUS-Restricted-Interfaces"
                .into(),
        )
    } else if name.ends_with(".Error.Cancelled") {
        CaptureError::Unavailable(
            "KWin cancelled the screenshot, which it does when it cannot render to an image (it needs an OpenGL \
             context) and for a window that is excluded from screenshots"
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

/// Encodes the raw image as PNG, row by row, so that no second copy of the picture is made. An image without
/// transparency goes out as RGB, a quarter smaller, and the compression is the fast one: the helper answers nothing
/// else while it encodes.
fn encode(image: &Image, data: &[u8]) -> Result<Vec<u8>, CaptureError> {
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
    let (convert, opaque): (Convert, bool) = match image.format {
        FORMAT_RGB32 => (|[b, g, r, _]| [r, g, b, 255], true),
        FORMAT_ARGB32 => (|[b, g, r, a]| [r, g, b, a], false),
        FORMAT_ARGB32_PREMULTIPLIED => (
            |[b, g, r, a]| {
                [
                    unpremultiply(r, a),
                    unpremultiply(g, a),
                    unpremultiply(b, a),
                    a,
                ]
            },
            false,
        ),
        FORMAT_RGBX8888 => (|[r, g, b, _]| [r, g, b, 255], true),
        FORMAT_RGBA8888 => (|pixel| pixel, false),
        FORMAT_RGBA8888_PREMULTIPLIED => (
            |[r, g, b, a]| {
                [
                    unpremultiply(r, a),
                    unpremultiply(g, a),
                    unpremultiply(b, a),
                    a,
                ]
            },
            false,
        ),
        other => {
            return Err(CaptureError::Failed(format!(
                "KWin sent an image in the format {other}, which the helper cannot read"
            )))
        }
    };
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
    encoder.set_compression(png::Compression::Fast);
    let mut header = encoder.write_header().map_err(|e| failed(&e))?;
    let mut writer = header.stream_writer().map_err(|e| failed(&e))?;
    if image.format == FORMAT_RGBA8888 && stride == row {
        writer.write_all(&data[..size]).map_err(|e| failed(&e))?;
    } else {
        let mut line = Vec::with_capacity(row);
        for pixels in data[..size].chunks_exact(stride) {
            line.clear();
            for pixel in pixels[..row].as_chunks::<4>().0 {
                let [r, g, b, a] = convert(*pixel);
                line.extend_from_slice(&[r, g, b]);
                if !opaque {
                    line.push(a);
                }
            }
            writer.write_all(&line).map_err(|e| failed(&e))?;
        }
    }
    writer.finish().map_err(|e| failed(&e))?;
    drop(header);
    Ok(png)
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
        let mut pixels = vec![0; reader.output_buffer_size()];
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
