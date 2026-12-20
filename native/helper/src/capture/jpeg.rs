//! Encoding of a screenshot as JPEG, for the frames of a stream: a JPEG of the same screen is quicker to produce than a
//! PNG, and smaller if the screen has photographs. A backend that has the raw image hands it over as a `Raster`; the
//! others hand over a PNG, which is decoded into one.

use std::io::Cursor;

use super::{CaptureError, MAX_IMAGE_BYTES};

#[path = "../../../common/raster.rs"]
mod raster;

pub use raster::Raster;

/// @param raster - The picture
/// @param quality - The JPEG quality, 1 to 100
/// @param scale - The size of the result in percent of the size of the picture, 1 to 100
/// @returns The picture as JPEG
pub fn encode_jpeg(raster: Raster, quality: u8, scale: u8) -> Result<Vec<u8>, CaptureError> {
    raster::encode_jpeg(raster, quality, scale)
        .map(|(jpeg, _)| jpeg)
        .map_err(CaptureError::Failed)
}

/// @returns The pixels of a PNG image; the transparency is dropped
pub fn decode_png(png: &[u8]) -> Result<Raster, CaptureError> {
    let failed = |e: &dyn std::fmt::Display| {
        CaptureError::Failed(format!("cannot read the image of the compositor: {e}"))
    };
    let mut decoder = png::Decoder::new(Cursor::new(png));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(|e| failed(&e))?;
    if reader.output_buffer_size() as u64 > MAX_IMAGE_BYTES {
        return Err(CaptureError::Failed(
            "the image of the compositor is too large".into(),
        ));
    }
    let mut data = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut data).map_err(|e| failed(&e))?;
    data.truncate(info.buffer_size());
    let channels = match info.color_type {
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        other => {
            return Err(CaptureError::Failed(format!(
                "the image of the compositor has the color type {other:?}, which the helper cannot read"
            )))
        }
    };
    let rgb = if channels == 3 {
        data
    } else {
        let (pixels, _) = data.as_chunks::<4>();
        let mut rgb = Vec::with_capacity(pixels.len() * 3);
        rgb.extend(pixels.iter().flat_map(|&[r, g, b, _]| [r, g, b]));
        rgb
    };
    Ok(Raster {
        width: info.width as usize,
        height: info.height as usize,
        rgb,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The way the PNG of a compositor goes to a JPEG when the backend has no raw image
    fn convert(png: &[u8], quality: u8, scale: u8) -> Result<Vec<u8>, CaptureError> {
        encode_jpeg(decode_png(png)?, quality, scale)
    }

    fn png_of(width: u32, height: u32, color: png::ColorType, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(color);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(data)
            .unwrap();
        out
    }

    /// @returns The width and height from the start-of-frame marker, where they follow the precision byte
    fn read_size(jpeg: &[u8]) -> (u16, u16) {
        assert_eq!(&jpeg[..2], [0xff, 0xd8], "not a JPEG");
        let mut at = 2;
        while at + 9 < jpeg.len() {
            assert_eq!(jpeg[at], 0xff);
            let marker = jpeg[at + 1];
            if (0xc0..=0xcf).contains(&marker) && ![0xc4, 0xc8, 0xcc].contains(&marker) {
                let height = u16::from_be_bytes([jpeg[at + 5], jpeg[at + 6]]);
                let width = u16::from_be_bytes([jpeg[at + 7], jpeg[at + 8]]);
                return (width, height);
            }
            at += 2 + usize::from(u16::from_be_bytes([jpeg[at + 2], jpeg[at + 3]]));
        }
        panic!("no frame header");
    }

    #[test]
    fn converts_an_rgb_image_without_scaling() {
        let png = png_of(4, 2, png::ColorType::Rgb, &[200; 4 * 2 * 3]);
        let jpeg = convert(&png, 80, 100).unwrap();
        assert_eq!(read_size(&jpeg), (4, 2));
    }

    #[test]
    fn converts_an_rgba_image_and_drops_the_transparency() {
        let png = png_of(3, 3, png::ColorType::Rgba, &[10, 20, 30, 0].repeat(9));
        let jpeg = convert(&png, 50, 100).unwrap();
        assert_eq!(read_size(&jpeg), (3, 3));
    }

    #[test]
    fn refuses_what_is_not_a_png() {
        let result = convert(b"not an image", 80, 100);
        assert!(matches!(result, Err(CaptureError::Failed(_))));
    }

    #[test]
    fn refuses_an_image_without_color() {
        let png = png_of(2, 2, png::ColorType::Grayscale, &[1, 2, 3, 4]);
        assert!(matches!(
            convert(&png, 80, 100),
            Err(CaptureError::Failed(_))
        ));
    }
}
