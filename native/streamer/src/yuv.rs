//! RGB pictures as I420 for H.264, in the limited range of BT.709, which the stream says (see `openh264.rs`).

use crate::raster::Raster;

pub struct I420 {
    /// Even, as is the height
    pub width: usize,
    pub height: usize,
    pub y: Vec<u8>,
    pub u: Vec<u8>,
    pub v: Vec<u8>,
}

/// Turns the picture into I420 in `out`, whose memory is reused. A last odd column or row is cut off.
pub fn convert_to_i420(raster: &Raster, out: &mut I420) {
    let (width, height) = (raster.width & !1, raster.height & !1);
    (out.width, out.height) = (width, height);
    out.y.resize(width * height, 0);
    out.u.resize(width * height / 4, 0);
    out.v.resize(width * height / 4, 0);
    if width == 0 || height == 0 {
        return;
    }
    let row_bytes = raster.width * 3;
    let chroma = out
        .u
        .chunks_exact_mut(width / 2)
        .zip(out.v.chunks_exact_mut(width / 2));
    let rows = raster.rgb.chunks_exact(row_bytes * 2);
    for ((pair, luma), (u, v)) in rows.zip(out.y.chunks_exact_mut(width * 2)).zip(chroma) {
        let (top, bottom) = pair.split_at(row_bytes);
        let (luma_top, luma_bottom) = luma.split_at_mut(width);
        for x in 0..width {
            luma_top[x] = compute_luma(&top[x * 3..x * 3 + 3]);
            luma_bottom[x] = compute_luma(&bottom[x * 3..x * 3 + 3]);
        }
        for x in 0..width / 2 {
            // The mean of the four pixels that one chroma sample covers
            let at = x * 6;
            let mean = |c: usize| {
                let sum = [
                    top[at + c],
                    top[at + 3 + c],
                    bottom[at + c],
                    bottom[at + 3 + c],
                ]
                .map(i32::from)
                .iter()
                .sum::<i32>();
                (sum + 2) / 4
            };
            let (r, g, b) = (mean(0), mean(1), mean(2));
            u[x] = (((-26 * r - 86 * g + 112 * b + 128) >> 8) + 128) as u8;
            v[x] = (((112 * r - 102 * g - 10 * b + 128) >> 8) + 128) as u8;
        }
    }
}

fn compute_luma(rgb: &[u8]) -> u8 {
    let [r, g, b] = [rgb[0], rgb[1], rgb[2]].map(i32::from);
    (((47 * r + 157 * g + 16 * b + 128) >> 8) + 16) as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    fn convert(width: usize, height: usize, pixel: [u8; 3]) -> I420 {
        let raster = Raster {
            width,
            height,
            rgb: pixel.repeat(width * height),
        };
        let mut out = I420 {
            width: 0,
            height: 0,
            y: Vec::new(),
            u: Vec::new(),
            v: Vec::new(),
        };
        convert_to_i420(&raster, &mut out);
        out
    }

    #[test]
    fn maps_black_white_and_red_to_the_limited_range_of_bt709() {
        for (rgb, y, u, v) in [
            ([0, 0, 0], 16, 128, 128),
            ([255, 255, 255], 235, 128, 128),
            ([255, 0, 0], 63, 102, 240),
        ] {
            let out = convert(2, 2, rgb);
            assert_eq!((out.y[0], out.u[0], out.v[0]), (y, u, v), "{rgb:?}");
        }
    }

    #[test]
    fn cuts_off_an_odd_column_and_row_and_sizes_the_planes() {
        let out = convert(5, 3, [9, 9, 9]);
        assert_eq!((out.width, out.height), (4, 2));
        assert_eq!((out.y.len(), out.u.len(), out.v.len()), (8, 2, 2));
    }
}
