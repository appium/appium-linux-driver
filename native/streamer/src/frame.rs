//! A picture as the compositor hands it over: raw pixels of 4 bytes each. The order of the channels depends on the format
//! that was negotiated; the fourth byte is padding or transparency, which a screen does not use.

use crate::raster::Raster;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PixelFormat {
    /// Blue, green, red, padding: the order that both KWin and Mutter prefer
    Bgrx,
    Bgra,
    Rgbx,
    Rgba,
}

pub struct RawFrame {
    pub width: u32,
    pub height: u32,
    /// The bytes of a row, with the padding
    pub stride: usize,
    pub format: PixelFormat,
    pub data: Vec<u8>,
    /// When the compositor made the picture, in microseconds on the clock of PipeWire
    pub pts_us: i64,
}

impl RawFrame {
    /// @returns The picture as RGB pixels without padding
    /// @throws If the data holds less than the size says
    pub fn to_raster(&self) -> Result<Raster, String> {
        let (width, height) = (self.width as usize, self.height as usize);
        let row = width
            .checked_mul(4)
            .filter(|row| *row <= self.stride)
            .ok_or_else(|| {
                format!(
                    "the stride {} is shorter than a row of {width} pixels",
                    self.stride
                )
            })?;
        let needed = self
            .stride
            .checked_mul(height.saturating_sub(1))
            .and_then(|rows| rows.checked_add(row))
            .ok_or("the picture is too large")?;
        if width == 0 || height == 0 || self.data.len() < needed {
            return Err(format!(
                "the picture of {width}x{height} needs {needed} bytes, and {} came",
                self.data.len()
            ));
        }
        let mut rgb = vec![0u8; width * height * 3];
        let blue_first = matches!(self.format, PixelFormat::Bgrx | PixelFormat::Bgra);
        for (out_row, line) in rgb
            .chunks_exact_mut(width * 3)
            .zip(self.data.chunks(self.stride))
        {
            for (out, pixel) in out_row
                .as_chunks_mut::<3>()
                .0
                .iter_mut()
                .zip(line[..row].as_chunks::<4>().0)
            {
                if blue_first {
                    out.copy_from_slice(&[pixel[2], pixel[1], pixel[0]]);
                } else {
                    out.copy_from_slice(&pixel[..3]);
                }
            }
        }
        Ok(Raster { width, height, rgb })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(format: PixelFormat, stride: usize, data: Vec<u8>) -> RawFrame {
        RawFrame {
            width: 2,
            height: 2,
            stride,
            format,
            data,
            pts_us: 0,
        }
    }

    #[test]
    fn turns_bgr_pixels_into_rgb_and_drops_the_padding_of_a_row() {
        let data = vec![
            1, 2, 3, 255, 4, 5, 6, 255, 0, 0, 0, 0, //
            7, 8, 9, 255, 10, 11, 12, 255, 0, 0, 0, 0,
        ];
        let raster = frame(PixelFormat::Bgrx, 12, data).to_raster().unwrap();
        assert_eq!(raster.rgb, [3, 2, 1, 6, 5, 4, 9, 8, 7, 12, 11, 10]);
    }

    #[test]
    fn keeps_the_order_of_rgb_pixels_and_drops_the_fourth_byte() {
        let data = vec![1, 2, 3, 9, 4, 5, 6, 9, 7, 8, 9, 9, 10, 11, 12, 9];
        for format in [PixelFormat::Rgbx, PixelFormat::Rgba] {
            let raster = frame(format, 8, data.clone()).to_raster().unwrap();
            assert_eq!(raster.rgb, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        }
        let raster = frame(PixelFormat::Bgra, 8, data).to_raster().unwrap();
        assert_eq!(raster.rgb, [3, 2, 1, 6, 5, 4, 9, 8, 7, 12, 11, 10]);
    }

    #[test]
    fn accepts_a_last_row_without_the_padding() {
        // Two rows of 8 bytes at a stride of 12: the data ends where the last pixel does
        let raster = frame(PixelFormat::Rgbx, 12, vec![0; 12 + 8])
            .to_raster()
            .unwrap();
        assert_eq!((raster.width, raster.height), (2, 2));
    }

    #[test]
    fn refuses_a_picture_that_is_too_short_or_has_a_short_stride() {
        assert!(frame(PixelFormat::Rgbx, 8, vec![0; 15])
            .to_raster()
            .is_err());
        assert!(frame(PixelFormat::Rgbx, 4, vec![0; 64])
            .to_raster()
            .is_err());
        let empty = RawFrame {
            width: 0,
            ..frame(PixelFormat::Rgbx, 8, vec![0; 16])
        };
        assert!(empty.to_raster().is_err());
    }
}
