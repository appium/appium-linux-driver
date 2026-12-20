//! Pixels as RGB, and their size and encoding as JPEG. The helper (for a screenshot) and the streamer (for the pictures
//! of a stream) both use it, through a `#[path]` module, so that a picture is the same from either.

use std::thread;

use jpeg_encoder::{ColorType, Encoder};

/// The largest side that a JPEG can have
const MAX_JPEG_SIDE: usize = u16::MAX as usize;

/// A picture of 8-bit RGB pixels, without padding and without transparency: a screen has none
pub struct Raster {
    pub width: usize,
    pub height: usize,
    /// `width * height` pixels of three bytes, row after row
    pub rgb: Vec<u8>,
}

/// @param raster - The picture
/// @param quality - The JPEG quality, 1 to 100
/// @param scale - The size of the result in percent of the size of the picture, 1 to 100
/// @returns The picture as JPEG, and its size (after the scaling)
pub fn encode_jpeg(
    raster: Raster,
    quality: u8,
    scale: u8,
) -> Result<(Vec<u8>, (usize, usize)), String> {
    let raster = scale_down(raster, scale);
    if raster.width > MAX_JPEG_SIDE || raster.height > MAX_JPEG_SIDE {
        return Err(format!(
            "the image is larger than {MAX_JPEG_SIDE} pixels, which JPEG cannot hold"
        ));
    }
    let mut jpeg = Vec::new();
    Encoder::new(&mut jpeg, quality)
        .encode(
            &raster.rgb,
            raster.width as u16,
            raster.height as u16,
            ColorType::Rgb,
        )
        .map_err(|e| format!("cannot encode the image as JPEG: {e}"))?;
    Ok((jpeg, (raster.width, raster.height)))
}

/// Shrinks the picture to `scale` percent of its size; a side never goes below 1 pixel
fn scale_down(raster: Raster, scale: u8) -> Raster {
    if scale >= 100 {
        return raster;
    }
    let scaled = |side: usize| (side * usize::from(scale) / 100).max(1);
    let (width, height) = (scaled(raster.width), scaled(raster.height));
    shrink(raster, width, height)
}

/// A smaller picture is shrunk in no time, and needs no threads
const MIN_PIXELS_FOR_THREADS: usize = 2_000_000;
const MAX_THREADS: usize = 4;

/// Shrinks the picture to a size that is not larger than its own, each new pixel being the mean of the pixels that it covers
pub fn shrink(raster: Raster, width: usize, height: usize) -> Raster {
    if (width, height) == (raster.width, raster.height) {
        return raster;
    }
    // Sums a row of the source at a time, and multiplies by a reciprocal instead of dividing each pixel
    let columns: Vec<(usize, usize)> = (0..width).map(|x| span(x, width, raster.width)).collect();
    let mut rgb = vec![0; width * height * 3];
    // A large picture is shrunk in bands of lines, one for each thread
    let threads = if raster.width * raster.height < MIN_PIXELS_FOR_THREADS {
        1
    } else {
        thread::available_parallelism().map_or(1, |n| n.get().min(MAX_THREADS))
    };
    let lines = height.div_ceil(threads).max(1);
    thread::scope(|scope| {
        for (band, part) in rgb.chunks_mut(lines * width * 3).enumerate() {
            let (raster, columns) = (&raster, &columns);
            scope.spawn(move || shrink_lines(raster, columns, height, band * lines, part));
        }
    });
    Raster { width, height, rgb }
}

/// Makes the lines of `part`, the first of which is the `top`-th of a picture that is `height` lines high
fn shrink_lines(
    raster: &Raster,
    columns: &[(usize, usize)],
    height: usize,
    top: usize,
    part: &mut [u8],
) {
    let width = columns.len();
    let narrowest = raster.width / width;
    let stride = raster.width * 3;
    let mut sums = vec![[0u32; 3]; width];
    for (y, line) in (top..).zip(part.chunks_exact_mut(width * 3)) {
        let (y0, y1) = span(y, height, raster.height);
        sums.fill([0; 3]);
        for row in raster.rgb[y0 * stride..y1 * stride].chunks_exact(stride) {
            let pixels = row.as_chunks::<3>().0;
            for (sum, &(x0, x1)) in sums.iter_mut().zip(columns) {
                for pixel in &pixels[x0..x1] {
                    sum[0] += u32::from(pixel[0]);
                    sum[1] += u32::from(pixel[1]);
                    sum[2] += u32::from(pixel[2]);
                }
            }
        }
        // A column covers `narrowest` pixels of the source, or one more
        let counts = [narrowest, narrowest + 1].map(|n| ((y1 - y0) * n) as u64);
        let reciprocals = counts.map(|count| (1u64 << 40).div_ceil(count));
        for ((pixel, sum), &(x0, x1)) in line
            .as_chunks_mut::<3>()
            .0
            .iter_mut()
            .zip(&sums)
            .zip(columns)
        {
            let wider = x1 - x0 - narrowest;
            for (value, &total) in pixel.iter_mut().zip(sum) {
                let rounded = u64::from(total) + counts[wider] / 2;
                *value = ((rounded * reciprocals[wider]) >> 40) as u8;
            }
        }
    }
}

/// @returns The pixels of the source that the `index`-th pixel of the target covers; never empty
fn span(index: usize, target: usize, source: usize) -> (usize, usize) {
    let start = index * source / target;
    let end = ((index + 1) * source / target).max(start + 1);
    (start, end.min(source))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shrinks_to_the_mean_of_the_pixels_that_each_new_one_covers() {
        let small = [(36, 22), (19, 11), (10, 7), (3, 2), (1, 1), (37, 5)].map(|to| ((37, 23), to));
        // The last is large enough to be shrunk in bands
        for ((width, height), (w, h)) in small.into_iter().chain([((1920, 1100), (1280, 733))]) {
            let rgb: Vec<u8> = (0..width * height * 3)
                .map(|i| (i * 7919 % 256) as u8)
                .collect();
            let source = Raster {
                width,
                height,
                rgb: rgb.clone(),
            };
            let shrunk = shrink(source, w, h);
            for (i, &value) in shrunk.rgb.iter().enumerate() {
                let (x0, x1) = span(i / 3 % w, w, width);
                let (y0, y1) = span(i / 3 / w, h, height);
                let covered = (y0..y1).flat_map(|y| (x0..x1).map(move |x| (y * width + x) * 3));
                let sum: usize = covered.map(|at| usize::from(rgb[at + i % 3])).sum();
                let count = (x1 - x0) * (y1 - y0);
                assert_eq!(
                    usize::from(value),
                    (sum + count / 2) / count,
                    "{w}x{h} at {i}"
                );
            }
        }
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

    fn grey(width: usize, height: usize, value: u8) -> Raster {
        Raster {
            width,
            height,
            rgb: vec![value; width * height * 3],
        }
    }

    #[test]
    fn encodes_a_picture_and_tells_its_size() {
        let (jpeg, size) = encode_jpeg(grey(4, 2, 200), 80, 100).unwrap();
        assert_eq!(size, (4, 2));
        assert_eq!(read_size(&jpeg), (4, 2));
    }

    #[test]
    fn scales_the_size_by_the_percentage_and_keeps_a_side_of_one_pixel() {
        let (jpeg, size) = encode_jpeg(grey(40, 20, 7), 80, 50).unwrap();
        assert_eq!((size, read_size(&jpeg)), ((20, 10), (20, 10)));
        assert_eq!(encode_jpeg(grey(40, 20, 7), 80, 1).unwrap().1, (1, 1));
    }

    #[test]
    fn averages_the_pixels_that_a_scaled_pixel_covers() {
        // A row of black and white pixels, halved: every new pixel is grey
        let raster = Raster {
            width: 4,
            height: 1,
            rgb: [0, 0, 0, 255, 255, 255, 0, 0, 0, 255, 255, 255].to_vec(),
        };
        let scaled = scale_down(raster, 50);
        assert_eq!((scaled.width, scaled.height), (2, 1));
        assert_eq!(scaled.rgb, [128, 128, 128, 128, 128, 128]);
    }

    #[test]
    fn covers_every_source_pixel_when_the_size_is_not_divisible() {
        let spans: Vec<_> = (0..3).map(|i| span(i, 3, 7)).collect();
        assert_eq!(spans, [(0, 2), (2, 4), (4, 7)]);
    }
}
