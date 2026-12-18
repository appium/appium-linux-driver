//! KWin: its screenshot service writes the raw image, and the helper encodes it as PNG. KWin 6.8 has
//! `org.kde.KWin.ScreenShot3`, which hands the image over in a memfd; older versions have `ScreenShot2`, which writes it
//! into a pipe that the caller gives. KWin 6.7 and older let a client use ScreenShot2 only through a desktop file that
//! lists `org.kde.KWin.ScreenShot2` in `X-KDE-DBUS-Restricted-Interfaces`. Both need a compositor that renders to an
//! image: OpenGL up to KWin 6.6, a render device after that.

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::os::fd::OwnedFd;
use std::os::unix::fs::FileExt;
use std::thread;

use zbus::blocking::{Connection, Proxy as BusProxy};
use zbus::zvariant::{OwnedValue, Value};

use super::{Backend, CaptureError, Target};
use crate::window::{connect_to_service, Rect};

const KWIN: &str = "org.kde.KWin";
const PATH: &str = "/org/kde/KWin/ScreenShot2";
const INTERFACE: &str = "org.kde.KWin.ScreenShot2";
const PATH_3: &str = "/org/kde/KWin/ScreenShot3";
const INTERFACE_3: &str = "org.kde.KWin.ScreenShot3";
/// Pixels beyond this many are not read: 16384 x 16384 at 4 bytes each, far above any screen
const MAX_IMAGE_BYTES: u64 = 1 << 30;

struct Kwin {
    bus: Connection,
    /// The unique name of the KWin that was found, so that a program that takes the name later is not asked
    owner: String,
    /// Whether KWin has ScreenShot3, which is then used
    memfd: bool,
}

/// Connects to a running KWin
pub fn connect() -> Result<Box<dyn Backend>, String> {
    let Some((bus, owner)) = connect_to_service(KWIN)? else {
        return Err("KWin is not running".into());
    };
    let memfd = BusProxy::new(&bus, owner.as_str(), PATH_3, INTERFACE_3)
        .and_then(|proxy| proxy.get_property::<u32>("Version"))
        .is_ok();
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
        let pipe = thread::spawn(move || read_all(reader));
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
        let data = pipe
            .join()
            .map_err(|_| CaptureError::Failed("reading the image failed".into()))?;
        let meta = called.map_err(|e| explain(e, target))?;
        let data = data.map_err(|e| CaptureError::Failed(format!("cannot read the image: {e}")))?;
        Ok((meta, data))
    }

    fn proxy(
        &self,
        path: &'static str,
        interface: &'static str,
    ) -> Result<BusProxy<'_>, CaptureError> {
        BusProxy::new(&self.bus, self.owner.as_str(), path, interface)
            .map_err(|e| CaptureError::Failed(format!("cannot reach KWin: {e}")))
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
    if let zbus::Error::MethodError(name, ..) = &e {
        let name = name.as_str();
        let message = if name.ends_with(".Error.NoAuthorized") {
            Some(
                "KWin does not let the helper take screenshots: up to KWin 6.7 a desktop file has to list \
                 org.kde.KWin.ScreenShot2 in X-KDE-DBUS-Restricted-Interfaces",
            )
        } else if name.ends_with(".Error.Cancelled") {
            Some(
                "KWin cancelled the screenshot, which it does when it cannot render to an image: it needs \
                 OpenGL, or a render device in KWin 6.8",
            )
        } else {
            None
        };
        if let Some(message) = message {
            return CaptureError::Unavailable(message.into());
        }
        if name.ends_with(".Error.InvalidWindow") {
            if let Target::Window(id) = target {
                return CaptureError::NotFound(format!("window {id} no longer exists"));
            }
        }
        if name.ends_with(".Error.InvalidArea") {
            return CaptureError::InvalidParams("the area is not inside the screen".into());
        }
    }
    CaptureError::Failed(format!("KWin failed to take the screenshot: {e}"))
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

/// Encodes the raw image as PNG
fn encode(image: &Image, data: &[u8]) -> Result<Vec<u8>, CaptureError> {
    let rgba = to_rgba(image, data)?;
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, image.width, image.height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder
        .write_header()
        .and_then(|mut writer| writer.write_image_data(&rgba))
        .map_err(|e| CaptureError::Failed(format!("cannot encode the image: {e}")))?;
    Ok(png)
}

/// @returns The pixels as straight RGBA, without the padding at the end of each row
fn to_rgba(image: &Image, data: &[u8]) -> Result<Vec<u8>, CaptureError> {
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
    let convert: fn([u8; 4]) -> [u8; 4] = match image.format {
        FORMAT_RGB32 => |[b, g, r, _]| [r, g, b, 255],
        FORMAT_ARGB32 => |[b, g, r, a]| [r, g, b, a],
        FORMAT_ARGB32_PREMULTIPLIED => |[b, g, r, a]| {
            [
                unpremultiply(r, a),
                unpremultiply(g, a),
                unpremultiply(b, a),
                a,
            ]
        },
        FORMAT_RGBX8888 => |[r, g, b, _]| [r, g, b, 255],
        FORMAT_RGBA8888 => |pixel| pixel,
        FORMAT_RGBA8888_PREMULTIPLIED => |[r, g, b, a]| {
            [
                unpremultiply(r, a),
                unpremultiply(g, a),
                unpremultiply(b, a),
                a,
            ]
        },
        other => {
            return Err(CaptureError::Failed(format!(
                "KWin sent an image in the format {other}, which the helper cannot read"
            )))
        }
    };
    let mut rgba = Vec::with_capacity(row * height);
    for line in data[..size].chunks_exact(stride) {
        for pixel in line[..row].chunks_exact(4) {
            rgba.extend_from_slice(&convert([pixel[0], pixel[1], pixel[2], pixel[3]]));
        }
    }
    Ok(rgba)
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

    #[test]
    fn reads_bgra_as_rgba_and_drops_the_padding_of_a_row() {
        // Two pixels per row, a stride of 12 bytes: 4 bytes of padding
        let data = [
            1, 2, 3, 255, 4, 5, 6, 255, 0, 0, 0, 0, //
            7, 8, 9, 255, 10, 11, 12, 255, 0, 0, 0, 0,
        ];
        let rgba = to_rgba(&image(2, 2, 12, FORMAT_RGB32), &data).unwrap();
        assert_eq!(
            rgba,
            [3, 2, 1, 255, 6, 5, 4, 255, 9, 8, 7, 255, 12, 11, 10, 255]
        );
    }

    #[test]
    fn undoes_the_premultiplied_alpha() {
        let data = [64, 32, 16, 128, 9, 9, 9, 0];
        let rgba = to_rgba(&image(2, 1, 8, FORMAT_ARGB32_PREMULTIPLIED), &data).unwrap();
        assert_eq!(rgba, [32, 64, 128, 128, 0, 0, 0, 0]);
    }

    #[test]
    fn keeps_straight_and_opaque_formats() {
        assert_eq!(
            to_rgba(&image(1, 1, 4, FORMAT_RGBA8888), &[1, 2, 3, 4]).unwrap(),
            [1, 2, 3, 4]
        );
        assert_eq!(
            to_rgba(&image(1, 1, 4, FORMAT_RGBX8888), &[1, 2, 3, 0]).unwrap(),
            [1, 2, 3, 255]
        );
        assert_eq!(
            to_rgba(&image(1, 1, 4, FORMAT_ARGB32), &[3, 2, 1, 9]).unwrap(),
            [1, 2, 3, 9]
        );
    }

    #[test]
    fn refuses_what_does_not_fit_the_description() {
        assert!(
            to_rgba(&image(2, 2, 8, FORMAT_RGB32), &[0; 15]).is_err(),
            "too little data"
        );
        assert!(
            to_rgba(&image(2, 1, 4, FORMAT_RGB32), &[0; 8]).is_err(),
            "stride below a row"
        );
        assert!(
            to_rgba(&image(0, 1, 4, FORMAT_RGB32), &[0; 4]).is_err(),
            "no width"
        );
        assert!(
            to_rgba(&image(1, 1, 4, 99), &[0; 4]).is_err(),
            "unknown format"
        );
        assert!(to_rgba(&image(u32::MAX, u32::MAX, u32::MAX, FORMAT_RGB32), &[]).is_err());
    }

    #[test]
    fn encodes_a_png_that_reads_back() {
        let png = encode(
            &image(2, 1, 8, FORMAT_RGBA8888),
            &[1, 2, 3, 255, 4, 5, 6, 255],
        )
        .unwrap();
        let decoder = png::Decoder::new(std::io::Cursor::new(png));
        let mut reader = decoder.read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size()];
        let info = reader.next_frame(&mut pixels).unwrap();
        assert_eq!((info.width, info.height), (2, 1));
        assert_eq!(pixels, [1, 2, 3, 255, 4, 5, 6, 255]);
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
